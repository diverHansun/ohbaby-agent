# Edit 的先读检查与 Write 的写入规则

> 本文是待用户审核的方案。决定的来历见 [00](00-discussion.md)，现状见 [01](01-problem-analysis-and-current-state.md)，参考项目见 [03](03-reference-projects.md)，验收见 [04](04-test-and-acceptance.md)。
>
> 路径相对 `packages/ohbaby-agent/src/`，以 `tests/` 开头的相对仓库根目录。行号是规划时的快照，定位以符号为准。
>
> 本轮只改 `tools/` 下的工具和一个新增的记录模块，加上 `adapters/ui-runtime/composition.ts` 的组装与清理。不建模块级改进文档。

## 2.1 方案总览

`read` 或符合规则的 Bash 命令读出文件后，工具在当前代理的作用域记下路径和版本。`edit` 在锁内检查这条记录：没有记录就提示先读，版本变了就提示重读。通过检查后仍须匹配 `old_string`。工具成功提交新内容后刷新记录，同一代理可以接着编辑。

`write` 可以直接调用，模型无需先调 `read` 或传 `expected_mtime_ms`。新建文件时，若别人在提交前抢先创建了同名文件，则保留对方的内容。已有文件读失败时拒绝覆盖，原字节保留。

### 普通文本的覆盖规则与待讨论的读取边界

1. **普通已有文本可以整份替换。** 按用户建议，`write` 可直接覆盖此前没读过的普通 UTF-8 文本。工具自己读取旧目标，确认它能作为文本处理。已有有效版本记录时也要比对，发现变化就提示重读。首次覆盖只能核对本次调用期间观察到的版本。

2. **什么样的 Bash 读取算数。** 首版优先支持前台、单文件、能确定输出内容的简单命令。建议只有命令成功、输出未截断、确实返回了文件内容且执行前后版本一致，才登记。首批建议支持单文件的 `cat`、`head`、`tail` 和确实返回匹配行的 `grep`。例如 `head -n 30 README.md` 与分页 `read` 一样能展示相关段落；`grep -l` 只有文件名，不能登记。命令范围待审核。
3. **同一条回复里同时请求读和改。** 模型此时已经写好了修改参数。建议首次修改要求读取结果已在之前一轮返回。若只要求工具执行顺序，保护较弱，但少一项状态判断。这个选择不需要调整调度器的优先级。

分页读取满足 `edit` 的先读要求。

## 2.2 设计决策表

> 这里的 S1–S10 是**方案层面**的设计决策，编号只在本文内用。00 里的 D1–D9 是**用户已确认的决定**，两者不是同一套编号。

| 编号 | 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|---|
| S1 | 记录什么 | 路径 → `{ version }`，`version` 是 S2 的五元组。不存正文 | 判断"读后是否被改"够用；内存占用小 | 存正文（claude-code、ZCode）；存内容哈希 | mtime 变了就必须重读，没法用"内容相同"兜底 |
| S2 | 版本怎么比 | 记录和比对都用和 `read` 一样的五元组 `dev:ino:size:mtimeNs:ctimeNs`，五个字段全等才算没变 | 复用 `read-file-page.ts` 已有的 `version()`；原子替换会换 inode，只比 mtime 判不出来 | 只比 mtime；mtime + size（opencode 旧版） | `touch`、格式化、`git checkout` 都会触发重读，多一次往返 |
| S3 | "读后被改"要不要内容兜底 | 第一版不要 | 需要存正文或哈希；S1 已经选了不存。格式化误报的表现是多读一次，代价可接受 | 存哈希兜底（ZCode） | 格式化、git checkout 后要重读一次 |
| S4 | 分页读 | 算读过 | 用户决定（00 的 D3）；模型常只读相关段落 | 只算完整读 | 分页读后别处被改，模型可能基于不全的理解改 |
| S5 | `bash` 读命令 | 算读过，保守识别 | 用户决定（00 的 D2）；复用现有 shell 解析器 | 不算（最初的建议）；宽松识别 | 识别规则要维护；识别不了的命令读不算 |
| S6 | `write` 的 `expected_mtime_ms` | 去掉参数，机制统一 | 用户决定（00 的 D1）；模型不用再回传值 | 保留参数作为可选的第二道校验 | 旧会话里模型可能还在传，多余参数会被 schema 拒绝 |
| S7 | 记录存哪里 | 新模块 `tools/utils/file-read-state.ts`，按 `scopedSessionKey` 分组 | 与 `TodoService` 同形；工具层的事不往 core 塞 | 放 `core/`；放 `ToolExecutionContext` 上 | 工具工厂要多接一个参数 |
| S8 | 生命周期 | 进程内，不持久化；子代理作用域结束、会话删除或 rewind 时清 | 用户决定（00 的 D6）；压缩不清 | 持久化到会话存储 | 重启后要重读 |
| S9 | 拒绝时的报错 | 明确说"先读"还是"重读"，给出文件路径 | 让模型一次改对 | 笼统报错 | — |
| S10 | `dry_run` | 预览沿用各自工具的准入规则 | 预览与实写给出一致结果 | 跳过 | `edit` 预览未读文件也会被拒 |

## 2.3 详细方案

### Stage 1：读取记录模块（纯内存，无 I/O）

新增 `tools/utils/file-read-state.ts`。

**对外接口**（不写死实现细节，实施时按仓库命名习惯调整）：

```ts
interface FileReadStateEntry {
  readonly version: readonly [string, string, string, string, string]; // dev, ino, size, mtimeNs, ctimeNs
}

class FileReadStateStore {
  record(context: Pick<ToolExecutionContext, "sessionId" | "contextScopeId">, path: string, version: Version): void;
  get(context: ..., path: string): FileReadStateEntry | undefined;
  delete(context: ..., path: string): void;
  releaseScope(sessionId: string, contextScopeId?: string): void;
  releaseSession(sessionId: string): void;
  dispose(): void;
}
```

**要求**：

- key 用 `scopedSessionKey({ sessionId, contextScopeId })`（`utils/scoped-session.ts`）分组，组内用规范化后的绝对路径。
- **路径由调用方解析，store 不碰文件系统。** `record`/`get`/`delete` 收到的 `path` 必须是调用方已经用 `resolvePathForExisting(context, path)`（它做 `realpath`）解析过的结果。store 只做 `scopedSessionKey` + 路径的字符串拼接，不 import `tools/utils/context.ts` 也不做 `path.resolve`——这样它保持纯内存，也避免"读登记的 key 和 edit 查的 key 不是同一个"这类 bug。工具里已经有解析结果，直接传进来，不要再解析一次。
- 记录版本用 bigint stat 的 `[dev, ino, size, mtimeNs, ctimeNs]`，转成字符串存。把 `read-file-page.ts` 里的 `version()`（第 28-32 行）提到这个模块或一个共享的 util，两边共用一份，不要复制。
- 不设容量上限，不做 LRU。第一版靠作用域清理控制内存；真出现内存问题再单独处理。
- 只依赖 `ToolExecutionContext` 的类型，不 import 调度器、context、agent。
- 单测：记录、查询、删除、按作用域清、按会话清、两个作用域互不可见。

### Stage 2：`read` 登记

改 `tools/read.ts`：

- `readFilePage` 的 metadata 里已有 `mtimeMs`、`sizeBytes`，但没有五元组。建议把已校验的版本作为内部返回值交给调用方。它只有 `createReadTool` 一个调用点，无需向模型公开或写进工具消息。
- `createReadTool(store)` 在 `readFilePage` 成功后调 `store.record(context, resolvedPath, version)`。
- 分页读（offset/limit、cursor）同样登记，版本取这一页读到的那个版本。
- 登记失败不能改变 `read` 的结果：包在 try/catch 里，失败就当没记录（后续 `edit` 会要求重读，安全方向）。

### Stage 3：`edit` 和 `write` 检查与刷新

**`edit`（`tools/edit.ts`）**：

1. 拿锁后、读文件前：查 `store.get(context, existingPath)`。
   - 没有记录 → 抛错：`Cannot edit <path>: the file has not been read in this session. Read it first with the read tool, then retry.`
   - 有记录 → 读文件，使用与所读内容一致的版本（避免读旧内容后按路径取到新版本）；不一致 → 抛错：`Cannot edit <path>: the file has changed since it was last read. Read it again, then retry.`
2. 匹配、替换、预算检查保持不变。
3. 写盘成功后记录这次实际提交的文件版本。单独在写后按路径 stat，可能读到另一写者刚换上的文件；无法确认是自己提交的版本时，清除记录，让下次操作先读。
4. `dry_run` 也要做第 1 步；不做第 3 步。
5. schema 里删掉 `expected_mtime_ms`。

**`write`（`tools/write.ts`）**：

1. 拿锁后：目标不存在 → 允许新建。如果别人在提交前创建了同名文件，本次新建应失败并提示先读。当前普通 rename 会覆盖刚出现的目标，免读新建需要“仅当不存在时提交”的语义。
2. 目标存在 → 工具内部检查目标是否为可读文本。可读取、可解码且没有已知的版本冲突时，允许直接覆盖。打不开、属于二进制或解码失败时保留旧文件。若该作用域有旧版本记录，发现变化就拒绝覆盖并提示重读。跳过或省略 diff 预览不能代替文本检查。
3. 写盘成功后登记新版本；拿不到就删记录。
4. `dry_run` 同样要过第 2 步。
5. schema 里删掉 `expected_mtime_ms`；`getExpectedMtimeMs`、`assertExpectedMtimeMs`、`readExpectedMtimeMs`（`tools/utils/text-files.ts`）确认无其他调用方后删掉。**`normalizeMtimeMs` 保留**——`readWrittenFileMetadata`（`text-files.ts:501`）还在用。

**新建文件的登记 key**：`write` 新建一个文件时，`resolveWritableFile` 返回的是 `writePath`（`text-files.ts:386-401`），不一定是 `resolvePathForExisting` 的 realpath 结果（父目录是符号链接时两者不同）。登记前要先对刚写好的文件调一次 `resolvePathForExisting`，拿到和 `read`/`edit` 一致的 key；拿不到就 `delete`（下次要求重读）。否则模型"新建 → 再改"会莫名被拒，而 E12/E13 只覆盖已存在文件的读/改，覆盖不到这条。

**旧编码和二进制文件。** 已确认读取失败时保留原字节。旧测试中通过传入修改时间替换旧文件的路径将关闭。

**错误类型**：用普通 `Error`，和现有的 `File mtime mismatch`（`text-files.ts:255`）一致，调度器会包成 `ExecutionError` 发给模型（`core/tool-scheduler/scheduler.ts:1142`）。不要用 `ToolParameterError`——那是参数写错时用的。

**工具描述**：`edit` 的描述写明编辑前先读；`write` 的描述说明可直接调用及目标冲突时的行为；Bash 命令清单随待确认项 2 定稿。顺带把 `read` 描述里已经有的 "use instead of cat/head/tail/sed -n" 保留不动。

### Stage 4：`bash` 读命令登记

新增 `tools/utils/bash-read-files.ts`：输入 `ShellAnalysisResult` 和命令上下文，输出"这条命令读了哪些文件"。

**数据从哪来。** 生产路径在调度器准备阶段解析命令，执行阶段收到的 `ShellExecutionBinding` 没有完整的命令分析。可在准备阶段保留已识别的候选路径，也可以仅对候选命令在启动前调用现有解析器。版本必须在启动前取得一次，退出后再比一次。原稿的“退出后才解析、才 stat”可能把旧输出登记到新版文件上。

**原稿的命令候选**（候选范围待确认；下面仅描述静态筛选，还要满足登记条件）：

| 条件 | 判定 |
|---|---|
| 整体 | `completeness === "complete"`；`commands.length === 1`（只认单条命令） |
| 这条命令 | `danger === "readonly"`；`hasDynamic === false`；`cwd` 不为 `undefined`；`pipelineId` 为 `undefined`（不在管道里）；`inlineEval` 为空；`executedScript` 为空 |
| 没被包装 | `source` 去掉首尾空白后的第一个词（转小写）必须等于 `root`（同样转小写）。见下面"包装器" |
| 命令种类 | `root` 属于白名单：`cat`、`head`、`tail`、`grep`、`get-content`。**不要加 `egrep`/`fgrep`**——它们不在 `READONLY_ROOTS`（`shell/command-classifier.ts:12-27`）里，会落到默认的 `mutating` 被第一条排掉；`extractShellPathFacts` 的 search 分支也只认 `grep`/`rg`/`select-string`（`shell/path-args.ts:157`），它们的 `pathArgs` 不可信 |
| 路径参数 | 恰好一个；不含通配符（`*?[]{}`）；不是 `-`（stdin） |
| 参数形态 | 只接受能从 `tokens` 静态读懂的形式：`cat [-n] <file>`；`head`/`tail` `-n N`、`-N` 或 `--lines=N`；`grep [-n] [-i] [-F] <pattern> <file>`。出现任何其他 flag 就放弃 |
| `sed` | **不认**。见下面的实测 |

**包装器**：解析器会把 `env`、`sudo`、`command`、`nohup`、`exec`、`time` 剥掉（`shell/analysis/parser.ts:59`、`178-212` 的 `unwrap`），剥完之后的 `tokens`、`root`、`danger` 和裸命令一模一样。所以 `env cat f.txt` 在 `danger`/`hasDynamic`/`pathArgs` 上全都过关，会被错误登记。`sudo` 是个例外——`detail.sudo` 会让它变成 `dangerous`（`shell/command-classifier.ts:118-120`），本来就过不了第一条；但 `env`、`nohup`、`time`、`command`、`exec` 都需要这条"没被包装"的判断。

**为什么这些条件够用**（2026-12-04 用仓库里的 `analyzeShellCommand` 实测，结果见 [04 §4.7](04-test-and-acceptance.md)）：

| 命令 | 解析结果 | 登不登记 |
|---|---|---|
| `cat f.txt` | `readonly`，`paths: [f.txt]` | 登记 |
| `head -n 5 f.txt`、`tail -5 f.txt`、`grep -n foo f.txt` | `readonly`，`paths` 正确 | 登记 |
| `cat a.txt b.txt` | `readonly`，`paths: [a.txt, b.txt]` | 不登记（路径参数不止一个） |
| `cat f.txt \| grep x` | `pipelineId: 1` | 不登记（管道） |
| `cat f.txt > g.txt` | `danger: mutating` | 不登记（重定向写） |
| `cat $f` | `completeness: incomplete`，`hasDynamic: true` | 不登记 |
| `cd sub && cat f.txt` | 两条命令 | 不登记（`commands.length !== 1`） |
| `sed -n '1,5p' f.txt`、`sed -n 3p f.txt` | `danger: mutating`，`paths: []` | 不登记 |
| `env cat f.txt` | `readonly`，`paths: [f.txt]`，但 `source` 是 `env cat f.txt` | 不登记（被包装） |

`sed` 的情况：现有分类器（`shell/command-classifier.ts`）没有 `sed` 分支，默认落到 `mutating`；`extractShellPathFacts` 的 `PATH_COMMANDS` 也不含 `sed`，所以 `pathArgs` 是空的。要让 `sed -n` 被识别，得同时改这两处——那是 shell 分类器的改动，影响面超出本议题（`danger` 还被权限和沙箱用）。本轮不改，`sed -n` 读文件后 `edit` 仍会要求用 `read` 再读一次。工具描述里不要把 `sed -n` 写成"算读过"，避免给模型错误预期。

`danger === "readonly"` 由分类器保证（`shell/command-classifier.ts:116-176`）：带 `>` 重定向算 `mutating`，`sudo` 算 `dangerous`。`hasDynamic === false` 排除了变量和命令替换。`pipelineId` 排除管道。

**登记时机和做法**：

- 只在前台命令、状态 `completed` 时登记。`waitForForeground` 返回的 `ShellJobSnapshot`（`tools/bash.ts:424-434`）里有 `status`、`truncated`、`exitCode`。后台任务、被中断、超时的都不登记——它们的输出模型没完整看到。
- `result.truncated === true` 时不登记（命令输出有缺失）。
- 只对合格候选核对执行前后的规范路径和版本。两次不同、任一次取不到版本、退出失败、结果没有显示文件内容时，均不授予新记录。用例要覆盖命令读到 A、结束时路径已指向 B 的情况。
- 静态命令和版本能对上，也不证明终端展示了普通文本。Bash 登记的可用输出随待确认项 2 确定。避免为解释短输出而全量解码任意大小的文件。

- 登记失败不影响 `bash` 的结果。

**不做**：不解析 stdout 内容，不识别 `less`/`more`/`rg`/`find`，不识别带管道的命令，不给"写类命令改了你读过的文件"加提示。

### Stage 5：组装、清理与文档

**组装（`tools/builtin.ts`、`adapters/ui-runtime/composition.ts`）**：

- `createReadTool(store)`、`createEditTool(store)`、`createWriteTool(store)`、`createBashTool({ ..., fileReadState: store })`。
- `createBuiltinTools(options)` 新增 `fileReadState?: FileReadStateStore`，缺省时创建新实例。`BUILTIN_TOOLS` 常量同样自建一个（它目前没有调用方）。
- `composition.ts` 创建一次 `store`，传给 `createBuiltinTools`，并在 `dispose` 里 `store.dispose()`。

**清理**：

- `composition.ts:1403-1414` `releaseScope`（子代理作用域结束，走 `onClosed`）加 `store.releaseScope(input.sessionId, input.contextScopeId)`。
- `composition.ts:1523-1530` `resetRewoundSessionState` 加 `store.releaseSession(sessionId)`。rewind 会把消息历史退回去，读取记录跟着清，模型在 rewind 之后要重读——这和"父代理没看过子代理改的文件"是同一条原则。
- **`SessionEvent.Removed` 处理器（`composition.ts:1562-1595`）里补一段**：父会话被删时，子代理作用域不一定会走 `onClosed`——这里只调了 `subagentHost.interruptByParent`（只 abort，`agents/subagent-host.ts:1311-1359`，不触发 `onClosed`），然后直接对每条 subagent record 调 `shellJobRegistry.disposeScope`。rewind 走的 `stopRewoundRoot`（`composition.ts:2011` → `subagent-host.ts:1026-1059`）同样不触发 `onClosed`。所以要在已有的 `subagentRecords.map(...)` 里，对每条 record 加 `store.releaseScope(record.sessionId, record.contextScopeId)`。不加的话，子代理的记录（key 是子 sessionId + subagentId）会在父会话删除或 rewind 后留在内存里。
- `cleanupExecution`（`composition.ts:1430-1443`）不动，它清的是 shell job 和 run，不是作用域。
- 压缩不动它。

**接线的验收**：`releaseScope` / `resetRewoundSessionState` / `SessionEvent.Removed` / `dispose` 这四处真的调到了 store，04 里的 T7–T9 验不了（它们只测 store 自己的方法）。至少要有一个 composition 级的用例：起一个带子代理作用域的运行时，删掉父会话，断言 store 里没有残留的 key。见 [04 §4.5](04-test-and-acceptance.md) 的 I13。

**文档**：

- `docs/tools/data-model.md` §3.2、§3.3：去掉 `expected_mtime_ms`，分别说明 `edit` 的先读要求与 `write` 的写入规则。
- `docs/tools/dfd-interface.md` §4.2、§4.3：同步参数和错误场景；§4.1 `read` 的返回 metadata 补 `mtimeMs`（现在文档里写的字段和代码对不上，一并对齐）。
- `docs/tools/architecture.md`：`:58` 现在写"edit 不维护 read-before-edit 会话状态"，改后过期，要改；`:148`、`:150`、`:158` 的参数说明同步。
- `docs/tools/test.md`：`:91`、`:95`、`:100` 的用例描述同步。
- `docs/tools/goals-duty.md` 的工具表不动（职责没变）。
- `core/context/tool-metadata-projection.ts` 不改：`read` 的模型可见 metadata 保留 `mtimeMs`（无害），`write`/`edit` 的 `mtimeMs` 也保留（调试有用）。模型可见字段是显式白名单（`:209-217`），Stage 2 新增的 `version` 不会被带出去。

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent/src/tools/utils/` | `file-read-state.ts`、`bash-read-files.ts` 及各自单测 | `read-file-page.ts`（内部返回已校验版本） | — | `version()` 抽出来共用 |
| `packages/ohbaby-agent/src/tools/utils/text-files.ts` | — | 复用现有读写辅助，旧文件覆盖规则见 2.1 第 1 项 | `getExpectedMtimeMs`、`assertExpectedMtimeMs`、`readExpectedMtimeMs`（确认无其他调用方后）。**`normalizeMtimeMs` 保留**，`readWrittenFileMetadata`（`:501`）还在用 | — |
| `packages/ohbaby-agent/src/tools/` | — | `read.ts`、`edit.ts`、`write.ts`、`bash.ts`、`builtin.ts` 及 `edit.unit.test.ts`、`write.unit.test.ts`、`read.unit.test.ts`、`bash.unit.test.ts` | — | 工厂加参数；schema 去 `expected_mtime_ms` |
| `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts` | — | 创建、传参、四处清理 | — | — |
| `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts` | — | **不改** | — | 模型可见字段是显式白名单（`:209-217`），新增的 `version` 不会被带出去 |
| `docs/tools/` | — | `data-model.md`（§3.2、§3.3）、`dfd-interface.md`（§4.1、§4.2、§4.3）、`architecture.md`（`:58`、`:148`、`:150`、`:158`，其中 `:58` 写的"edit 不维护 read-before-edit 会话状态"改后过期）、`test.md`（`:91`、`:95`、`:100`） | — | 权威参数契约 |

**测试里所有出现 `expected_mtime_ms` 的地方**（schema 收紧后这些会运行时报错，一个都不能漏）：

| 文件 | 怎么处理 |
|---|---|
| `tools/edit.unit.test.ts:75-84` | 删掉断言 `deprecated: true` 的用例 |
| `tools/write.unit.test.ts` | 删掉相关用例 |
| `tools/files.scheduler.integration.test.ts`（8 处）、`tools/resource-admission.integration.test.ts`（3 处）、`tools/session-storage.scheduler.integration.test.ts`（3 处） | 去掉参数，或按新机制补一次 `read` |
| `core/tool-scheduler/preparation.integration.test.ts`、`agents/subagents/result-artifacts.scheduler.integration.test.ts` | 同上 |
| `tests/integration/tools/file-tools.integration.test.ts` | 改"不读也能覆盖"的用例 |
| `tests/integration/adapters/ui-runtime/admission.integration.test.ts:175` | 去掉参数 |
| `tests/smoke/tui-real-provider.smoke.test.tsx:882` | 去掉参数 |

`docs/problem-lists/` 下其他议题里出现的 `expected_mtime_ms` 属历史文档，不改。

## 2.5 API / 协议 / 迁移与兼容

| 项 | 说明 |
|---|---|
| 工具 schema | `edit`、`write` 去掉 `expected_mtime_ms`。`additionalProperties: false`，旧会话里模型若还传这个参数会被拒绝，报参数错误。模型能从报错里看出来，改一次就适应 |
| 模型可见的工具描述 | `edit` 说明先读要求，`write` 说明新建和覆盖规则 |
| 不变的部分 | `read` 的参数和返回、`edit` 的匹配规则、`write` 的预算和原子写、文件锁、资源排队 |
| `bash` 行为 | 不变。登记是工具内部的副作用，失败不影响命令结果 |
| 对外协议 | 无。SDK 导出的工具类型不变（`Tool` 接口没动） |

## 2.6 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 识别不了的 `bash` 读命令不算读过 | 模型被拒一次，再调 `read` | 这是有意的纠正行为；错误信息里写明 `read` 工具怎么用 |
| 格式化、git checkout、`touch` 让版本变了 | 模型要重读一次 | 接受。第一版不做内容兜底（S3） |
| 工具和记录之间的路径不一致 | `read` 记了、`edit` 查不到 | 路径由调用方解析成 `resolvePathForExisting` 的结果再传给 store；04 有专门的用例 |
| `read` 登记成功但 `edit` 拿锁后文件已被别人改 | 报"重读" | 正确行为 |
| 同一批调用里 `read` 和 `edit` 同一个文件 | 调度器按资源冲突串行，顺序不保证 | 首次读和改同批时是否放行见待确认项 3，调度器无需改变顺序 |
| 内存增长 | 长会话读很多文件 | 每条记录只有路径和 5 个字符串（版本五元组）；作用域清理会回收。接受 |
| 模型在子代理里读、父代理里改 | 被拒 | 用户决定的行为（00 的 D4、D5） |
| `bash` 的识别规则依赖解析器重跑 | 解析器开销翻倍 | 优先复用现有分析；若选择重跑，仅对候选命令执行 |

**并发边界。** 进程内锁能协调 ohbaby 自己的写者。`rename` 保证读者不会看到只写了一半的文件，但外部编辑器仍可能在版本检查与替换之间写入。写后也不能把别人在该路径发布的新版本登记成自己的。只有能确认本次写入的版本时才刷新，无法确认就让下次重读。

**回滚**：整个改动是工具层的加法。回滚只需把 `createBuiltinTools` 里的 `fileReadState` 换成空实现或删掉检查那几行，`edit`/`write` 回到"只靠 `old_string` 匹配 / `expected_mtime_ms`"（需要从 git 恢复 `expected_mtime_ms` 相关代码）。没有数据迁移，没有持久化状态。

## 2.7 与 00 边界对齐检查

| 00 的决定 | 02 里的落点 |
|---|---|
| D1 `edit` + `write` 一起改，去掉 `expected_mtime_ms` | Stage 3、2.5 |
| D2 `read` 和 `bash` 读命令都算读过 | Stage 2、Stage 4 |
| D3 分页读算读过 | Stage 2 |
| D4 按 `sessionId + contextScopeId` | Stage 1 |
| D5 子代理改过的文件父代理要重读 | Stage 1 的分组 + Stage 5 的 `releaseScope` |
| D6 不持久化 | S8、Stage 1 |
| D7 压缩不清 | Stage 5 |
| D8 `bash` 保守识别、截断不算 | Stage 4 |
| D9 只放本议题，不建模块级文档 | 文首说明、2.4 |

## 2.8 不在本轮

| 项 | 原因 | 00 里有吗 |
|---|---|---|
| 读取记录持久化、会话恢复后重建 | 用户决定不做 | 有 |
| "读后被改"的内容兜底（存哈希或正文） | 第一版不需要，代价是多读一次 | 00 §3 没有；属方案层取舍，见 S3 |
| `bash` 写类命令后的"你读过的文件被改了"提示 | 超出"读没读过"的范围 | 有 |
| 模块级改进文档（`docs/tools/improve-1/`） | 改动量不大，不与原设计文档冲突 | 有（D9） |
| 工具说明、提示词的大改 | 只在工具描述里补一句"先读再改" | 有 |
| MCP 工具的读写状态 | MCP 工具不走内置 `read`/`edit`/`write` | 有 |
| 识别更多 `bash` 读命令（`less`、`rg`、`find`、管道、`sed -n`） | 拿不准就不登记；等真实使用里发现误拒多了再扩 | 00 §3 没有；属 D8 的细化 |
| 改 shell 分类器让 `sed`/`egrep`/`fgrep` 变成 readonly | `danger` 还被权限和沙箱用，影响面超出本议题 | 00 §3 没有；属方案层取舍，见 Stage 4 |
| 调度器保证同批调用里 `read` 先于 `edit` | 调度器排序问题 | 00 §3 没有；属方案层取舍 |
| 按读取范围（行区间）判断"改的地方是否在读过的范围内" | 已有分页接口足够使用，用户已确认分页算读过 | 00 §3 没有；属方案层取舍 |
