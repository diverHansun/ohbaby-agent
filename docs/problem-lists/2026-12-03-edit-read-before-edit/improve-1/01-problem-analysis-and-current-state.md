# 现状与问题：edit / write 前的读取状态

> 基线：`main @ 1f869ed9`。路径相对 `packages/ohbaby-agent/src/`，以 `tests/` 开头的相对仓库根目录。行号是规划时的快照。

## 1. 问题

| 编号 | 问题 | 表现 |
|---|---|---|
| P1 | `edit` 不检查文件是否读过 | 模型可以凭记忆或猜测写 `old_string`；猜对了就改成功，猜错了才报错 |
| P2 | `write` 覆盖已有文件的保护依赖模型自己传参数 | 模型要从上一次 `read` 的 metadata 里翻出 `mtimeMs` 传回来，漏传或传错就失败 |
| P3 | 没有"本会话读过哪些文件、读的时候是什么版本"的记录 | 读后被外部改动（用户、格式化、并行 agent）无法和"模型没读"区分开 |
| P4 | 旧决定把"内容没被改动"当成了"模型看过文件" | 2026-06 的 edit-tool 议题据此选择不追踪读取状态 |

### 1.1 P1：`edit` 的现状

`edit` 工具的检查顺序（`tools/edit.ts:70-160`）：

1. 参数与预算校验（`old_string`/`new_string` 字节数、Unicode 合法性）。
2. 解析路径（`resolvePathForExisting`、`resolveWritableFile`）。
3. 拿文件锁（`withFileLock`）。
4. 读当前文件全文（`readTextFileContent`）。
5. `findEditMatch` 匹配 `old_string`：精确匹配优先，失败后走有限空白模糊匹配（`tools/utils/edit-match.ts:195-259`）。
6. 写回。

整个流程没有任何"这个文件本会话读过吗"的判断。`expected_mtime_ms` 参数在 schema 里标了 `deprecated: true`（`tools/edit.ts:43-48`），`execute` 里从不读它。

`old_string` 匹配能挡住什么：文件被改过、原来那段文字变了。它挡不住什么：模型没见过文件却猜对了（比如改一个常见的 `return null`），以及文件别处变了而模型对整体的理解过时了。

### 1.2 P4：旧决定的理由和它的盲区

[edit-tool 议题](../../edit-tool/02-借鉴优秀设计方案.md) §2.4.2 的结论是"`old_string` 匹配就是最好的编辑安全检查"。它列了 4 条理由（§2.4.1）：

| 旧理由 | 现在怎么看 |
|---|---|
| 时钟敏感：不同文件系统 mtime 精度不同 | 成立。本轮接受额外的重读，不做内容兜底，见 [02 的 S2、S3](02-optimization-plan-and-change-scope.md) |
| 虚假阳性：格式化、git checkout 改 mtime 但内容没变 | 成立。同上 |
| 状态管理负担：维护 Map 增加 bug 表面积 | 部分成立。本轮用一个独立的小模块承担，不散落在工具里 |
| 功能冗余：检查 mtime ≠ 验证内容完整性 | 这条把两件事混了。`old_string` 验证的是"要改的那段还在"，不是"模型看过文件" |

第四条是分歧点。"模型看过文件"是一个独立的安全属性：工具能验证哪个作用域成功读到了哪个版本。如果读和改来自同一条模型回复，纵使工具先执行读，模型生成修改参数时也还没收到结果。`old_string` 匹配通过与否，和模型是否看过文件没有因果关系。

## 2. 现状：各工具怎么工作

### 2.1 `read`

- `tools/read.ts:75-83`：解析路径后调 `readFilePage`。
- `tools/utils/read-file-page.ts`：
  - 打开文件前后各 stat 一次，用 `[dev, ino, size, mtimeNs, ctimeNs]` 五元组做版本（`version()`，第 28-32 行），中途变了就报 `File has changed`。
  - 分页：支持 `offset`/`limit` 和 `cursor` 续读；单次输出上限 50 KiB（`MAX_READ_OUTPUT_BYTES`），扫描上限 64 MiB。
  - 返回 metadata：`mtimeMs`、`sizeBytes`、`hasMore`、`nextCursor`、`nextOffset`、`lineCount`、`path`（第 274-296 行）。
- metadata 里 `mtimeMs` 会随 `<tool_metadata>` 发给模型（`core/context/tool-metadata-projection.ts:209-217`）。

`read` 没有任何"记下来"的副作用，读完就结束。

### 2.2 `write`

- `tools/write.ts:80-93`：拿锁后重新解析目标是否存在；存在就读文件头（`readWriteTargetHeader`）。
- `tools/utils/text-files.ts:245-260` `assertExpectedMtimeMs`：
  - 没传 `expected_mtime_ms` → `ToolParameterError: expected_mtime_ms is required when modifying existing file`。
  - 传了但和磁盘 mtime 不等 → `Error: File mtime mismatch ... Read the file again before modifying it.`
- 新建文件不需要这个参数。
- `tools/write.ts:45-49`：schema 里 `expected_mtime_ms` 的描述是"覆盖时传入上次 read 的 mtimeMs"。

现行规则只能检查传进来的数是否等于当前时间，无法判断调用者是否读过正文。现有集成测试直接用 `fs.stat` 取时间，就能覆盖一个 `read` 无法解码的文件。去掉参数同时放开这类覆盖，会取消今天已有的版本保护。见 `tests/integration/tools/file-tools.integration.test.ts:117`。

### 2.3 `edit`

见 §1.1。补充两点：

- `dry_run` 只影响是否写盘（`tools/edit.ts:131-152`），不影响任何检查。
- 模糊匹配（`lineTrimmed`、`indentationFlexible`、`whitespaceNormalized`）会容忍空白差异，所以 `old_string` 匹配上比"字节完全相同"更宽松。

### 2.4 `bash`

- `tools/bash.ts:136-166` `prepareShell`：命令先过 `analyzeShellCommand`（`shell/analysis/parser.ts:233`），得到 `ShellAnalysisResult`。
- `ShellAnalysisResult`（`shell/analysis/types.ts`）给每条命令给出：`root`、`tokens`、`pathArgs`、`danger`（`readonly`/`mutating`/`dangerous`）、`hasDynamic`、`cwd`（相对初始 cwd 的词法目录，control flow 不确定时缺失）、`pipelineId`，以及整体的 `completeness`（`complete`/`incomplete`）和 `incompleteReasons`。
- 路径参数由 `extractShellPathFacts`（`shell/path-args.ts:114`）按命令名提取，`PATH_COMMANDS` 已包含 `cat`、`head`、`tail`、`less`、`more`、`type`、`get-content`；`grep`/`rg`/`select-string` 单独处理。
- 命令分类在 `shell/command-classifier.ts:116-176`：`cat`/`head`/`tail`/`grep`/`get-content` 等是 `readonly`；带 `>` 重定向的算 `mutating`。
- 前台命令结束时 `tools/bash.ts:424-432` 拿到 `ShellJobSnapshot`（`shell-jobs/registry.ts:93-101`），其中有 `status`、`truncated`、`exitCode`、`metadata.startedAt`。
- 输出上限：前台 32,000 字符（`shell-jobs/foreground-output.ts:7` `BASH_OUTPUT_MAX_UNITS`），超了会截头去尾，`metadata.truncated` 为 true。
- 解析器已经能静态判断的东西很多（有没有重定向、管道、动态展开、cd 目标），所以"保守识别读命令"可以在它之上做，不需要另写一套 shell 解析。

`bash` 读完文件后同样不留任何记录。

### 2.5 工具的创建与注册

- `tools/builtin.ts:38-72` `createBuiltinTools`：每次调用创建一组新的工具实例。
- `tools/builtin.ts:74` `BUILTIN_TOOLS`：模块加载时创建的一组，目前仓库里没有调用方（只有 `tools/index.ts` 导出）。
- `adapters/ui-runtime/composition.ts:1631-1649`：运行时在这里创建并注册内置工具，每个进程一次。
- 工具工厂 `createReadTool()`、`createEditTool()`、`createWriteTool()`、`createBashTool()` 都不收参数，所以工具实例本身不带状态。
- 单元测试直接调工厂（`tools/edit.unit.test.ts:95` 等），自己造 `ToolExecutionContext`（只有 `sessionId`，没有 `contextScopeId`）。

### 2.6 会话与作用域标识

- `ToolExecutionContext`（`core/tool-scheduler/types.ts:95-117`）里有 `sessionId`、`contextScopeId?`、`runId?`。
- `utils/scoped-session.ts` `scopedSessionKey({sessionId, contextScopeId})`：内存态的规范 key，`contextScopeId` 为空时就是 `sessionId`。
- 主代理的 `contextScopeId` 是 `undefined`；子代理是 `subagentId`（`agents/subagent-host.ts:1461`），并且子代理有自己的 `sessionId`（子会话，`agents/subagent-host.ts:1448-1453`）。
- 已有按作用域存状态的先例：`tools/todo.ts:161-` `TodoService` 用 `todoScopeKey({sessionId, contextScopeId, workScopeId})` 做 key，提供 `releaseScope`、`release`、`dispose`。
- 作用域清理的挂载点：`adapters/ui-runtime/composition.ts:1403-1414` `releaseScope`（子代理作用域结束时）、`:1523-1530` `resetRewoundSessionState`（会话被删或 rewind 时）、`:1563-1566` `SessionEvent.Removed`。

### 2.7 并发与顺序

- 调度器按资源冲突排队：同路径的 `write` 和 `read` 互斥（`core/tool-scheduler/resources.ts:66-77` `resourcesConflict`）。
- 同一批工具调用里，`read` 和 `edit` 同一个文件会串行执行，顺序由调度器决定。
- `withFileLock`（`tools/utils/file-locks.ts`）在工具内部再拿一次进程内锁，锁内重读文件。

### 2.8 压缩

- 压缩在 `core/context/context-manager.ts` 里做，只处理消息历史。
- `core/context/file-ops.ts` 在压缩摘要里附上"读过哪些文件、改过哪些文件"的路径清单（`extractFileOps` + `appendFileOpsSummary`，`context-manager.ts:782`）。它只是摘要里的文字，不参与任何工具检查。

## 3. 跨模块一致性

| 观察 | 说明 |
|---|---|
| `read` 返回 `mtimeMs`，`write` 要求传回 `mtimeMs`，`edit` 忽略它 | 三个工具对"版本"的理解不一致 |
| `bash` 已经有成熟的命令解析 | 可以复用，不需要新引入依赖 |
| 已有按作用域存状态的模式（`TodoService`） | 新模块照它的形状写，不发明新模式 |
| 工具工厂无参数 | 读取记录需要注入，要么改工厂签名，要么走 `ToolExecutionContext` |

## 4. 改动影响面（现状视角）

| 位置 | 会动到 |
|---|---|
| `tools/utils/` | 新增读取记录模块 |
| `tools/read.ts`、`tools/edit.ts`、`tools/write.ts`、`tools/bash.ts` | 各改几行到几十行 |
| `tools/builtin.ts` | 工厂签名和组装 |
| `adapters/ui-runtime/composition.ts` | 创建、注册、作用域清理 |
| `core/context/tool-metadata-projection.ts` | 确认不改。模型可见字段是显式白名单（`:209-217`），`mtimeMs` 保留给模型看也无害；`write` 不再要求回传它 |
| `docs/tools/data-model.md`、`docs/tools/dfd-interface.md` | 工具参数契约的权威文档，需要同步 |
| 现有测试 | 11 个测试文件用了 `expected_mtime_ms` 或"不读也能 edit"的前提，完整清单见 [02 §2.4](02-optimization-plan-and-change-scope.md) |

## 5. SWE 原则审视

- **状态是偶然复杂度的主要来源。** 本轮引入一个新的可变状态（读取记录），必须让它有明确的归属（工具层的一个模块）、明确的 key（会话 + 作用域 + 路径）、明确的生命周期（进程内，随作用域清理）。不要散落在各工具里。
- **依赖方向。** 读取记录模块只依赖 `ToolExecutionContext` 的类型，不依赖调度器、context、agent。工具依赖它，它不反向依赖工具。
- **KISS。** 不做持久化、不做内容哈希存储、不做 LRU。记录只保存判断"读过"和"读后是否被改"所需的最小信息。
- **不要重复造轮子。** `bash` 识别复用现有 `analyzeShellCommand`，不自己写 tokenizer；作用域 key 复用 `scopedSessionKey`。
- **可测。** 记录模块是纯内存操作，工具层的检查逻辑可以在现有单测框架里直接测，不需要起调度器。

## 6. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| [edit-tool 议题](../../edit-tool/02-借鉴优秀设计方案.md) | 本轮推翻其"不追踪读取状态"的决定，理由见 §1.2 |
| [edit-tool 议题 / 04](../../edit-tool/04-测试与验收标准.md) | 里面的 B1–B6 用例描述的是"带 `expected_mtime_ms` 的 edit"，与本轮方案不兼容，属历史文档 |
| `docs/tools/data-model.md` §3.2、§3.3 | 工具参数契约的权威文档，本轮要改 |
| `docs/tools/dfd-interface.md` §4.2、§4.3 | 接口文档，本轮要改（它现在写的返回结构也和代码有出入，一并对齐） |
| `docs/problem-lists/2026-09-19-execution-reliability/pre/b-file-tools.md` | 提到 `write` 检查 `expected_mtime_ms`，属历史调研 |
| [议题根 README](../README.md) | 范围、轮次地图、文档地图的索引 |
