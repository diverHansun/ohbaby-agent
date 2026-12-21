# 03 建议改动与验证

这里给出可以直接拿去改的内容。规则是：

- 一个问题一个改动块，可以只挑其中几块来改。
- 只为「中」和「高」把握的问题给改动；「低」的只记在 02 里。
- 每块都会改变模型行为，要一块一块单独测，不要一起上。

这次审计没有运行代码或提示词，所以还没测过任何一处改动在本项目上的效果。每处改动都要先测，再依赖。

## 1. 改动块

### 改动 1：注释规则（对应 02 的 B1）

文件：`packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`

```diff
-- Comments: default to writing none. Add one only where the *why* is non-obvious; never restate what the code already says.
+- Comments: match the surrounding code's comment density, naming, and idiom. Where the code has few comments, add one only where the *why* is non-obvious; never restate what the code already says.
```

为什么这样改：保留「别复述代码」这条真正有用的规则，去掉「默认不写」这个在注释多的项目里会出错的默认值。

改完后：在 `packages/ohbaby-agent` 下运行 `pnpm prompt:generate` 重新生成 `templates.generated.ts`，再检查 `src/core/system-prompt/__tests__/prompt-assets.unit.test.ts` 里有没有断言这句原文。改动 2、4、5 改的也是 prompt 文件，同样要重新生成。

### 改动 2：子代理报告的字数上限（对应 02 的 B2）

文件：`packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md`

```diff
-- Return short conclusions directly as text (for detailed reports, aim for about 1–2k tokens): what you did, what you found, and any files or evidence the primary agent needs.
+- Return your conclusions directly as text, as long as the primary agent needs to act on them and no longer: what you did, what you found, and any files or evidence the primary agent needs.
```

为什么这样改：说清楚读者是谁、要拿去干什么，把长短交给子代理判断。下面第 35 行已经写了「别贴大段代码，给出位置」，这条不用重复。

### 改动 3：去掉固定节奏的 todo 提醒（对应 02 的 B3）

文件：`packages/ohbaby-agent/src/services/reminder/todo.ts`

```diff
-      if (!missingAfterCompaction && (sinceWrite < 10 || sinceReminder < 10))
-        return undefined;
+      // Remind only when compaction removed the visible list.
+      if (!missingAfterCompaction) return undefined;
```

改完后：`sinceWrite`、`sinceReminder` 以及只为它们服务的 `writeIndex`、`reminderIndex` 都用不上了，一起删掉。`src/services/reminder/todo.unit.test.ts` 里断言「10 条消息后提醒」的用例，要改成断言「不再按节奏提醒」。删之前，用这几个变量名在整个仓库里搜一遍，确认没有别处依赖。

### 改动 4：压缩 todo 操作说明（对应 02 的 B3）

文件：`prompts/primary/base.md`，第 68-77 行的 `## Todo tracking` 小节整段替换。

```diff
 ## Todo tracking
-- Use the todo list for complex work with multiple meaningful stages, dependencies, or extended investigation. Skip it for simple questions, trivial edits, and one-step tasks.
-- Create a list after you understand the task well enough to propose credible steps, and before substantial implementation begins.
-- Read the current list before revising an existing plan. Preserve still-valid items and their planned order. ...
-- List order is the planned order, not a strict queue. Start any pending item whose prerequisites are met.
-- Mark an item `in_progress` only while it is actually being worked on. ...
-- Update the list at meaningful milestones or when scope changes, not after every command.
-- Mark an item `completed` only after its relevant verification succeeds. ...
-- A Todo list used during Goal mode belongs to that Goal and persists across its continuation turns. ...
-- When a Goal is replaced or its objective changes materially, read the current list and replace it ...
+- The user sees the todo list. Use it for work with several meaningful stages; skip it for simple questions and one-step edits.
+- Mark an item `completed` only after its verification succeeds.
+- During Goal mode the list belongs to the Goal and persists across continuation turns. The main agent maintains it; subagents do not. When the Goal's objective changes, replace the list with milestones for the new objective.
```

（diff 里省略号的地方是原文较长的句子，改的时候整段删除。）

为什么这样改：留下的三条都是模型自己不知道的事：用户看得到这个列表、什么时候算完成、Goal 模式下归谁管。排序、什么时候标记进行中这些操作细节，新模型自己会处理。「最多 10 项」已经写在 `todo_write` 的工具描述里，不用在 prompt 里再说。

### 改动 5：从 system prompt 删掉工具用法（对应 02 的 B4）

`bash` 的工具描述里已经写了各种场景该用哪个工具，也写了「独立的查询并行调用」（`packages/ohbaby-agent/src/tools/bash.ts:202-206`）。所以 prompt 里这两行大部分是重复的，直接删。唯一没写进工具描述的一句是「MCP 工具已经返回图片时，不要再调 `view_image`」，把它搬进 `view_image` 的描述。

文件：`prompts/primary/base.md`

```diff
-- Use `read` for line numbers and pagination, or inspect text with `bash` when a shell command is convenient. Use `list`, `glob`, and `grep` for discovery; use `bash` for builds, tests, git, and scripts. Issue independent file lookups as parallel dedicated-tool calls instead of packing them into one `bash` command.
-- Use `view_image` for local image files and saved image snapshots. If an MCP tool already returned an image inline, inspect it directly instead of calling `view_image` again. When asking a browser MCP tool to save a screenshot to a file, prefer a workspace-relative path (some servers reject external temp directories) and remove throwaway files when finished.
+- When asking a browser MCP tool to save a screenshot to a file, prefer a workspace-relative path (some servers reject external temp directories) and remove throwaway files when finished.
```

文件：`prompts/subagents/base.md`

```diff
 # Tool Use
-- Use `read` for line numbers and pagination, or inspect text with `bash` when a shell command is convenient. Use `list`, `glob`, and `grep` for discovery; use `bash` for builds, tests, git, and scripts. Issue independent file lookups as parallel dedicated-tool calls instead of packing them into one `bash` command.
-- Use `view_image` for local image files and saved image snapshots; skip it when an MCP tool already returned the image inline.
```

子代理 prompt 删完后 `# Tool Use` 小节就空了，标题一起删掉。

文件：`packages/ohbaby-agent/src/tools/view-image.ts`

```diff
       description:
-        "View a local PNG, JPEG, WebP or GIF, including an image snapshot from this session. Requires a model with vision. Animated images return the first frame. Use resize details internally unless the user asks.",
+        "View a local PNG, JPEG, WebP or GIF, including an image snapshot from this session. Requires a model with vision. Animated images return the first frame. Use resize details internally unless the user asks. Not needed when an MCP tool already returned the image inline.",
```

浏览器截图那句和具体工具无关，讲的是 MCP 服务的一个坑，属于环境事实，所以留在 prompt 里。

## 2. 只给方向、暂不给代码的改动

这两条牵涉面大，要先做设计或先测量，现在给代码块容易误导。

### A1：中途改工具列表和压缩方式

1. 先跑 `/claude-api preserved-thinking-migration`，量出三件事：在我们实际用的模型和路由上，每个会话平均丢多少思考块，是否出现 400，缓存命中率掉了多少。
2. 如果影响明显，再按下面的顺序改：
   - 最后一步保留工具列表，改发 `tool_choice: {type: "none"}`。这需要 `ohbaby-llm` 在三种协议上都支持传 `tool_choice`，目前代码里没有这个参数。
   - 中途新增工具，改用官方的「对话中途增加工具」机制。
   - 压缩方式最后再动。
3. 改动只放在 Anthropic 协议路由上。

### B5：给子代理显示已用时间

要先回答一个设计问题：时间每一步都在变，而现在的环境提醒只在内容变化时重发，每一步重发一条会占 token，也会留在历史里。官方给的两个位置是：

- 追加在最后一个工具结果的文字末尾；
- 作为只在当轮生效的 system 消息。

在 Anthropic 协议上，第二种需要用到 mid-conversation system message。另外两种协议要找各自的对应做法。显示格式建议用 `Elapsed: 340s / 1800s`，只给子代理加，主代理在非 Goal 模式下没有时间上限，不用加。

## 3. 怎么验证

### 3.1 先搭评测集

目前仓库里只有单元、集成、端到端这类功能测试，没有衡量 agent 行为好坏的评测集。上面的改动都要靠它来判断，所以先搭一个：

1. 从真实会话里挑 20 到 30 个任务，覆盖改代码、查问题、写文档、用子代理这几类。再加上 3 到 5 个现在经常做不好的难任务。
2. 每个任务写清楚「做成了」长什么样，能用测试或脚本判断的尽量自动判断。
3. 每次运行记录这些数：
   - 是否完成；
   - 总花费（主代理加所有子代理，按未缓存、缓存读、缓存写、输出分别计价），再除以完成的任务数；
   - 跑了几轮、用了多久；
   - 被 `output_length` 截断几次、触发几次压缩、子代理撞上步数上限几次。

ohbaby 已经按计费类别记录了每次请求的用量，第 3 步的数据大多现成。

### 3.2 测试顺序

| 顺序 | 改动 | 主要看什么 |
|---|---|---|
| 0 | 不改，原版跑 3 遍 | 分数和花费自己会波动多少 |
| 1 | A1 只测量，不改 | 丢了多少思考块、有没有 400、缓存命中率 |
| 2 | 改动 1（注释） | 在注释多和注释少的两类项目上，新代码的注释风格是否和周围一致 |
| 3 | 改动 2（子代理字数） | 主代理拿到报告后，还要不要再派一次或者自己再查一遍 |
| 4 | 改动 3、4（todo） | 一起测，因为是同一个问题。看 todo 列表会不会变得陈旧、任务完成率有没有变化 |
| 5 | 改动 5（工具用法） | 工具选择有没有出错，比如该用 `grep` 却用了 `bash` |

### 3.3 判断规则

- 一次只改一处，其他条件（任务、模型、`effort`）都不变，同一周内跑完。
- 差别小于原版自己的波动，就算没有结果。
- 删掉多余的东西，通常先看到省钱，分数不一定变；分数没变、花费下降，就算成功。
- 结果变差时，先读失败的记录，确认是改动造成的，再回退。回退时不要恢复原来的长写法，换一个更短的说法再测。
- 以后每次换默认模型，都用 01 的标准重审一遍。
