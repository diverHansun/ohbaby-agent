# Edit 先读与 Write 写入的测试和验收

> 对应方案见 [02](02-optimization-plan-and-change-scope.md)。路径相对 `packages/ohbaby-agent/src/`，以 `tests/` 开头的相对仓库根目录。
>
> 项目没有 `docs/test-blueprint.md`，按仓库现有约定：单元测试放在源码旁（`*.unit.test.ts`），集成测试放在 `tests/integration/`（`*.integration.test.ts`）。命令是 `pnpm test:unit`、`pnpm test:integration`。

> 本次复核先跑了现有 read、edit、write 单测和 file-tools 集成测试，4 个文件共 79 项通过。以下为计划中的验收，W9 已确认。普通已有文本按用户建议允许覆盖。I11 和 Bash 首批命令范围待讨论。

## 4.1 测试范围

| 层 | 覆盖什么 | 位置 |
|---|---|---|
| 单元 | 记录模块的存取和清理；`bash` 读命令识别；`edit`/`write`/`read` 各自的检查与登记；已有文件读失败后的覆盖行为 | `tools/utils/file-read-state.unit.test.ts`、`tools/utils/bash-read-files.unit.test.ts`、`tools/edit.unit.test.ts`、`tools/write.unit.test.ts`、`tools/read.unit.test.ts` |
| 集成 | 三个工具经调度器串起来：read → edit、read → write、bash 读 → edit、作用域隔离 | `tests/integration/tools/file-tools.integration.test.ts`（改现有） |
| 手工 | 真实会话里模型被拒后是否一次改对 | 见 §4.6 |

`tools/bash.unit.test.ts` 用假的 child process，不真跑命令；`bash` 的登记逻辑要在集成测试里用真命令验（`tests/integration/shell-tools/` 下已有真跑 bash 的搭法）。

## 4.2 单元测试：记录模块（新增 `tools/utils/file-read-state.unit.test.ts`）

| 编号 | 场景 | 期望 |
|---|---|---|
| T1 | 同一作用域记录后查询 | 拿到同一条记录 |
| T2 | 没记录过就查询 | `undefined` |
| T3 | 同一路径再记录一次 | 覆盖成新版本，只有一条 |
| T4 | 同一 `sessionId`、不同 `contextScopeId` | 互相查不到（子代理独立） |
| T5 | 不同 `sessionId`、同 `contextScopeId` | 互相查不到 |
| T6 | `contextScopeId` 为 `undefined` 和为某个字符串 | 是两个不同的作用域 |
| T7 | `releaseScope(sessionId, scopeId)` | 只清这个作用域，别的作用域和同会话主作用域不受影响 |
| T8 | `releaseSession(sessionId)` | 清掉这个会话下所有作用域（含主作用域），别的会话不受影响 |
| T9 | `dispose()` | 全清 |
| T10 | 记录里带特殊字符的路径（空格、`#`、`%`、`::`） | key 不串；`scopedSessionKey` 用 `encodeURIComponent` 就是为了这个 |
| T11 | `sessionId` 是另一个 `sessionId` 的前缀（如 `s` 和 `s1`） | `releaseSession("s")` 不会误清 `s1` 的记录 |

## 4.3 单元测试：`bash` 读命令识别（新增 `tools/utils/bash-read-files.unit.test.ts`）

以下是原草案列出的候选命令，按 02 待确认项 2 定下首批范围后收敛。用真实解析器验证命令语义，登记行为另走实际执行路径测试。

| 编号 | 命令 | 期望 |
|---|---|---|
| B1 | `cat f.txt` | 识别出 `f.txt` |
| B2 | `cat -n f.txt` | 识别出 `f.txt` |
| B3 | `head -n 5 f.txt`、`head -5 f.txt`、`head --lines=5 f.txt` | 识别出 `f.txt` |
| B4 | `tail -n 5 f.txt`、`tail -5 f.txt` | 识别出 `f.txt` |
| B5 | `grep foo f.txt`、`grep -n foo f.txt`、`grep -i -F foo f.txt` | 识别出 `f.txt` |
| B6 | `cat a.txt b.txt` | 不识别（路径参数不止一个） |
| B7 | `cat f.txt \| grep x`、`cat f.txt \| head` | 不识别（管道） |
| B8 | `cat f.txt > g.txt`、`cat f.txt >> g.txt` | 不识别（重定向写） |
| B9 | `cat $f`、`cat "$f"`、`cat $(echo f.txt)` | 不识别（动态展开） |
| B10 | `cd sub && cat f.txt`、`cd sub; cat f.txt` | 不识别（多条命令） |
| B11 | `sed -n '1,5p' f.txt`、`sed -n 3p f.txt` | 不识别。现有分类器把 `sed` 判成 `mutating` 且 `pathArgs` 为空（实测，见 §4.7） |
| B12 | `less f.txt`、`more f.txt`、`rg foo f.txt`、`find . -name x` | 不识别（不在白名单） |
| B13 | `cat *.txt`、`cat f?.txt`、`cat [ab].txt` | 不识别（通配符） |
| B14 | `cat -` | 不识别（stdin） |
| B15 | `cat -- f.txt` | 识别出 `f.txt`（`--` 之后是位置参数） |
| B16 | `cat -v f.txt`、`head -c 10 f.txt`、`grep -r foo f.txt` | 不识别（白名单之外的 flag） |
| B17 | 整个命令带注释或换行续行（`cat \\\n f.txt`） | 要么正确识别，要么不识别；不能识别错文件 |
| B18 | 路径含空格：`cat "my file.txt"` | 识别出 `my file.txt` |
| B19 | PowerShell：`Get-Content f.txt`（`shellKind: "powershell"`） | 识别出 `f.txt`；拿不准就不识别，但不能识别错 |
| B20 | `env cat f.txt`、`nohup cat f.txt`、`time cat f.txt`、`command cat f.txt`、`exec cat f.txt` | 不识别。解析器会把包装器剥掉（`shell/analysis/parser.ts:59`、`178-212`），剥完和裸 `cat` 一模一样，只能靠 [02 Stage 4](02-optimization-plan-and-change-scope.md) 的“`source` 首词必须等于 `root`”这条规则挡住 |
| B21 | `sudo cat f.txt` | 不识别（`detail.sudo` 让 `danger` 变成 `dangerous`，`shell/command-classifier.ts:118-120`） |
| B22 | `egrep foo f.txt`、`fgrep foo f.txt` | 不识别。它们不在 `READONLY_ROOTS`（`shell/command-classifier.ts:12-27`）里，落到默认 `mutating`；白名单里也不要写它们 |
| B23 | `cat data.bin`（内容是 `hello`，扩展名在二进制黑名单里）、`cat legacy.txt`（`0xff 0x00 0xfe`） | 不登记。`read` 读不了的文件，`bash` 也不让它变成“读过” |

## 4.4 单元测试：`read` / `edit` / `write`（改现有文件）

`createReadTool`、`createEditTool`、`createWriteTool` 现在要收 `store`，测试里自建一个。

**`read`（`tools/read.unit.test.ts`）**

| 编号 | 场景 | 期望 |
|---|---|---|
| R1 | 完整读一个文件 | 记录里有一条，版本等于文件当前五元组 |
| R2 | `offset`/`limit` 读一部分 | 同样登记 |
| R3 | 用 `cursor` 续读 | 登记的版本是这一页读到的版本 |
| R4 | 读一个不存在的文件 | 抛错，不登记 |
| R5 | `store` 抛错 | `read` 仍然成功返回（登记失败不影响读） |

**`edit`（`tools/edit.unit.test.ts`）**

| 编号 | 场景 | 期望 |
|---|---|---|
| E1 | 没读就 `edit` | 抛错，信息含 `has not been read` 和文件路径；文件未变 |
| E2 | `read` → `edit` | 成功；记录刷新成新版本 |
| E3 | `read` → `edit` → `edit`（同一文件第二次） | 两次都成功（记录已刷新，不用重读） |
| E4 | `read` → 外部改文件（内容变了）→ `edit` | 抛错，信息含 `has changed since`；文件未变 |
| E5 | `read` → 外部只 `touch`（内容没变，mtime 变了）→ `edit` | 抛 `has changed since`。这是 02 的 S3 不做内容兜底的直接后果，用例要写明这是预期行为 |
| E6 | `read` → 原子替换（写临时文件再 rename，inode 变了）→ `edit` | 抛 `has changed since` |
| E7 | `read` → `edit` 成功但刷新记录失败（模拟 stat 失败） | `edit` 成功；记录被删；下一次 `edit` 报"没读过" |
| E8 | `dry_run` 未读文件 | 抛"没读过"，不写盘 |
| E9 | `dry_run` 读过且版本一致 | 返回 diff，不写盘，记录不变 |
| E10 | `old_string` 匹配失败（文件没变） | 报原来的 `No occurrences found`，不是"没读过" |
| E11 | schema 里还有 `expected_mtime_ms` | 不存在 |
| E12 | `read` 用相对路径、`edit` 用绝对路径 | 能查到同一条记录（路径规范化一致） |
| E13 | 用软链接读、用真实路径改 | 能查到同一条记录（`resolvePathForExisting` 做 `realpath`） |
| E14 | 不同 `contextScopeId`：`read` 在 A、`edit` 在 B | 抛"没读过" |

**`write`（`tools/write.unit.test.ts`）**

| 编号 | 场景 | 期望 |
|---|---|---|
| W1 | 新建文件（目标不存在） | 成功；不需要先读；记录里写入新版本 |
| W1a | 在符号链接指向的目录下新建文件，再 `edit` 它 | 成功。登记前先对写好的文件调一次 `resolvePathForExisting` 拿 key，和 `read`/`edit` 一致（见 [02 Stage 3](02-optimization-plan-and-change-scope.md)） |
| W2 | 从未读过的普通 UTF-8 文件已存在，直接调用 `write` | 成功；文件内容等于传入的完整文本，未要求调用 `read` 或传时间戳 |
| W3 | 已读过且版本未变的普通文本，调用 `write` | 成功，写后刷新版本 |
| W4 | `read` → 外部改文件 → `write` | 拒绝修改，保留外部写入内容 |
| W5 | `write` 新建 → `edit` | 成功，代理可直接编辑自己刚写好的版本 |
| W5a | `write` 新建 → 外部改文件 → `edit` | 拒绝编辑，提示重新读 |
| W6 | `write` 新建 → `edit` → `edit` | 两次编辑均可使用工具刚提交的版本 |
| W7 | `dry_run` 写普通已有文件 | 准入结果与 W2 一致，不写盘 |
| W8 | 传了 `expected_mtime_ms` | 被 schema 拒绝（`additionalProperties: false`） |
| W9 | 已有二进制或非法 UTF-8 文件，分别验证直接 `write` 和先 `read` 失败再 `write`；包含超出 diff 预览上限且非法字节在尾部的文件 | 拒绝覆盖；逐字节断言原文件未变 |
| W9a | `bash cat` 读取同一类目标 | 依照约定的 Bash 读取范围；命令退出成功本身不能使直接覆盖生效 |
| W1b | 工具判断目标不存在，另一写者在实际提交前先创建 | 拒绝本次免读新建，对方写入的内容保持完整 |
| W6a | 工具提交成功，随后另一写者替换了路径；工具此时才尝试刷新记录 | 下次修改须重新读，不能把外部写入的版本记作自己刚写的版本 |
| W10 | `write` 新建的内容超过 `EDIT_MAX_BYTES`，仍在写入预算之内 | 新建成功，`edit` 仍受自己的大小上限约束 |
| W11 | schema 里还有 `expected_mtime_ms` | 不存在 |

## 4.5 集成测试（改 `tests/integration/tools/file-tools.integration.test.ts`）

用现有的 `fixture()` 搭法（真实调度器 + `createHostLocalEnvironment`），工具换成带同一个 `store` 的版本。

`fixture()`（`tests/integration/tools/file-tools.integration.test.ts:26-55`）现在不收 `contextScopeId`，`execute` 也是一次调一个工具。所以下面 I10、I11 要先扩 fixture：

- I10：给 `execute` 加一个可选的 `contextScopeId` 参数，传给 `scheduler.execute`。
- I11：使用真正的 `scheduler.executeBatch` 提交两个调用；另设一例先返回 read 结果，随后再提交 edit，以区分两种用户体验。
- I13：现有 `tests/integration/adapters/ui-runtime/` 下的用例是起完整运行时的，参考它们的搭法；也可以退一步在 composition 的接口层直接断言 `resetRewoundSessionState` 和 `SessionEvent.Removed` 触发了 `store.releaseSession` / `releaseScope`。

| 编号 | 场景 | 期望 |
|---|---|---|
| I1 | `read` → `edit` → `edit` | 两次都成功 |
| I2 | 不读直接 `edit` | `status: "error"`，错误信息给模型的是"先读" |
| I3 | 直接 `write` 新建 → `edit` | 都成功，无需额外调用 `read` |
| I4 | `bash` `cat f.txt` → `edit` | 成功（`bash` 读算读过） |
| I5 | `bash` `cat f.txt \| grep x` → `edit` | 被拒（管道不算） |
| I6 | `bash` `sed -n '1,5p' f.txt` → `edit` | 被拒（`sed` 不识别） |
| I7 | `bash` 输出被截断（`cat` 一个 > 32,000 字符的文件）→ `edit` | 被拒 |
| I8 | `bash` 后台任务里 `cat` → `edit` | 被拒（后台不算） |
| I9 | `bash` 命令失败（`cat 不存在的文件`）→ `edit` | 被拒 |
| I10 | 同一条命令读、另一条命令改，跨 `contextScopeId` | 被拒 |
| I11 | 本作用域此前未读，模型在同一条回复发出 `read` 和 `edit` | 待确认项 3。建议即使调度器恰好先读也拒绝本批修改，下一轮再改可成功 |
| I11a | Bash 已读出旧内容，返回前外部替换文件；另测截断和没有返回正文 | 不把新版本登记成已读，随后 `edit` 需要 `read` |
| I12 | `read` 的 `mtimeMs` 仍出现在发给模型的内容里 | 兼容现有断言（`formatToolResultContentForModel`） |
| I13 | 父会话被删（`SessionEvent.Removed`）后 | store 里没有残留的 key：主作用域和所有子代理作用域（子 sessionId + subagentId）都清了。现有 `resetRewoundSessionState` 只清主会话，子代理不保证走 `onClosed`，见 [02 Stage 5](02-optimization-plan-and-change-scope.md) |

## 4.6 手工验收

在一个真实会话里跑一遍，看模型被拒后的反应：

| 编号 | 场景 | 期望 |
|---|---|---|
| M1 | 让模型改一个它没读过的文件 | 被拒一次后，模型调 `read` 再 `edit`，一次通过 |
| M2 | 让模型用 `bash` 的 `cat` 读一个文件，然后改 | 通过 |
| M3 | 让模型用 `sed -n` 读一个文件，然后改 | 被拒，模型改用 `read` |
| M4 | 读文件 → 在编辑器里保存（format on save）→ 让模型改 | 被拒一次，模型重读后通过。确认这个额外往返可以接受 |
| M5 | 让主代理派子代理改一个文件，然后主代理接着改 | 主代理被拒，重读后通过 |
| M6 | 连续改同一个文件 5 次 | 5 次都成功，不用重读 |

## 4.7 现有 shell 解析器对读命令的实测结果

2026-12-04 用仓库里的 `analyzeShellCommand(command, "bash", "/tmp")` 跑出来的结果，是 [02 Stage 4](02-optimization-plan-and-change-scope.md) 识别规则和 §4.3 用例的依据。

| 命令 | `completeness` | `root` | `danger` | `hasDynamic` | `cwd` | `pipelineId` | `pathArgs` |
|---|---|---|---|---|---|---|---|
| `cat f.txt` | complete | cat | readonly | false | `.` | — | `[f.txt]` |
| `head -n 5 f.txt` | complete | head | readonly | false | `.` | — | `[f.txt]` |
| `tail -5 f.txt` | complete | tail | readonly | false | `.` | — | `[f.txt]` |
| `grep -n foo f.txt` | complete | grep | readonly | false | `.` | — | `[f.txt]` |
| `cat a.txt b.txt` | complete | cat | readonly | false | `.` | — | `[a.txt, b.txt]` |
| `cat f.txt \| grep x` | complete | cat、grep | readonly | false | `.` | 1 | `[f.txt]`、空 |
| `cat f.txt > g.txt` | complete | cat | **mutating** | false | `.` | — | `[f.txt, g.txt]` |
| `cat $f` | **incomplete** | cat | readonly | **true** | `.` | — | 空 |
| `cd sub && cat f.txt` | complete | cd、cat | mutating、readonly | false | `.`、`sub` | — | `[sub]`、`[f.txt]` |
| `sed -n '1,5p' f.txt` | complete | sed | **mutating** | false | `.` | — | **空** |
| `sed -n 3p f.txt` | complete | sed | **mutating** | false | `.` | — | **空** |
| `env cat f.txt` | complete | cat | readonly | false | `.` | — | `[f.txt]` |

`env cat f.txt` 这行说明：光看 `danger`/`hasDynamic`/`pathArgs` 三个字段是拦不住包装器的（`source` 是 `env cat f.txt`，`root` 是 `cat`）。规则里必须有一条“`source` 首词等于 `root`”。

结论：`danger`、`hasDynamic`、`pipelineId`、`commands.length` 四个字段足以把管道、重定向、动态展开、多命令挡在外面。`sed` 需要改分类器才能识别，本轮不改。

## 4.8 两个需要说清楚的行为

**W9 已确认。** 现行集成测试曾用 `fs.stat` 提供时间戳，成功替换一个无法解码的旧文件。新契约要求 `write` 拒绝这次覆盖，同时断言旧内容逐字节保持原样。

**E5 / M4：`touch` 和格式化后的重读。** 02 的 S3 选了不做内容兜底，所以 mtime 变了就必须重读。这是本轮明确接受的代价，不是缺陷。实施时不要为了"优化体验"偷偷加内容比对。

## 4.9 回归清单

改动不能破坏的现有行为：

| 项 | 怎么验 |
|---|---|
| `edit` 的精确匹配、模糊匹配、`replace_all`、CRLF/BOM 保留、预算上限、原子写 | `tools/edit.unit.test.ts` 现有用例全绿（除了显式改成"先读"的） |
| `write` 的新建、预算、BOM、原子写、diff 预览 | `tools/write.unit.test.ts` 现有用例全绿（除了 `expected_mtime_ms` 相关的） |
| `read` 的分页、cursor、50 KiB 上限、64 MiB 扫描上限、版本一致性 | `tools/read.unit.test.ts` 全绿 |
| `bash` 的输出截断、后台任务、超时、取消 | `tools/bash.unit.test.ts` 全绿 |
| 文件锁与资源排队 | `tools/utils/file-locks.unit.test.ts`、`core/tool-scheduler/*.integration.test.ts` 全绿 |
| 权限流程（`external_directory_write` 等） | `core/tool-scheduler/preparation.integration.test.ts`、`agents/subagents/result-artifacts.scheduler.integration.test.ts` 全绿（去掉 `expected_mtime_ms` 参数后） |
| 其它用到 `expected_mtime_ms` 的测试 | `tools/files.scheduler.integration.test.ts`、`tools/resource-admission.integration.test.ts`、`tools/session-storage.scheduler.integration.test.ts`、`tests/integration/adapters/ui-runtime/admission.integration.test.ts`、`tests/smoke/tui-real-provider.smoke.test.tsx` 全绿（清单见 [02 §2.4](02-optimization-plan-and-change-scope.md)） |
| `shell` 分类器 | 不改。`shell/analysis/*.unit.test.ts` 全绿 |
| 压缩摘要里的 `read-files` 清单 | `core/context/file-ops.ts` 不动 |

## 4.10 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| 编辑前要读 | `edit` 拒绝编辑当前代理未读的已有文件 | E1、I2 |
| 直接写入 | `write` 可直接新建或覆盖普通文本；已有文件读失败时保留原字节 | W1、W2、W9、I3 |
| 读后被改要重读 | 版本不一致时拒绝 | E4、E5、E6、W4 |
| 连续改不用重读 | 成功的 `edit`/`write` 刷新记录 | E3、W5、W6、M6 |
| `bash` 读算读过 | 按确认后的单文件命令清单验证，同时核对输出、退出状态和执行前后版本 | B1–B23、I4–I9 |
| 分页读算读过 | offset/limit、cursor 都登记 | R2、R3 |
| 作用域隔离 | 子代理和父代理的记录互不可见 | T4、T6、E14、I10 |
| 生命周期 | 作用域结束、会话删除或 rewind 时清；压缩不清 | T7、T8、T9（store 自身）+ I13（composition 真的接线了）+ 手工确认 |
| `bash` 识别挡得住包装器 | `env`/`nohup`/`time`/`command`/`exec`/`sudo` 包装的读命令不登记 | B20、B21 |
| `expected_mtime_ms` 已移除 | 两个 schema 都没有这个参数 | E11、W11 |
| 权威文档同步 | `docs/tools/data-model.md`、`docs/tools/dfd-interface.md` 已更新 | 人工核对 |
| 类型检查和全量单测 | `pnpm typecheck`、`pnpm test:unit` 通过 | 命令 |
| 集成测试 | `pnpm test:integration` 通过 | 命令 |

## 4.11 对抗性审查要点

| 攻击面 | 怎么攻 | 防御 | 残余风险 |
|---|---|---|---|
| 路径不一致让检查落空 | `read` 用一种写法登记、`edit` 用另一种写法查询，导致"没读过"变成"读过" | 两边都用 `resolvePathForExisting` 的结果做 key | 符号链接在读和改之间被改指向——`edit` 拿锁后会重读真实文件，`old_string` 匹配兜底 |
| 登记了但读到的是旧内容 | `read` 打开文件后、登记前文件被换掉 | `readFilePage` 在读完后重新 stat 并断言五元组一致才返回；登记用的就是这个版本 | 极窄的窗口，可接受 |
| `bash` 识别被绕过 | 构造一条看起来是 `cat`、实际不是的命令，让记录被错误登记 | 只认单条、无管道、无重定向、无动态展开、`readonly` 分类的命令；参数形态白名单；前后核对规范路径和版本，并检查输出是否包含正文 | 分类器本身判错。现有分类器对未知命令默认 `mutating`，方向是安全的 |
| `bash` 读的其实不是登记的文件 | `cat` 的路径参数解析错 | 登记前用 `resolvePathForExisting` 解析并 stat，解析不了就跳过 | 路径里含 `..` 越界时 `resolvePathForExisting` 会拒绝 |
| `dry_run` 绕过 | 用 `dry_run` 预览一个没读过的文件来"试错" | `dry_run` 同样过读取检查 | — |
| 记录无限增长 | 长会话读成千上万个文件 | 每条只有路径和 5 个字符串（版本五元组）；作用域清理回收 | 主会话的记录只在该会话删除或 rewind 时清。极端长会话可能积累，先观察 |
| 模型被拒后死循环 | 模型反复 `edit` 同一个没读的文件 | 错误信息明确说"先用 `read`"；`read` 的工具描述已说明它是读文件的工具 | 靠模型自觉。agent loop 的重复调用检测是另一个议题的事 |
| 并发 `edit` 同一文件 | 两个 `edit` 同时过检查 | 调度器按资源冲突串行；`withFileLock` 内重读并重新比对版本 | 不同作用域读的是旧版本时，后写者要重读；同一作用域自己刚写成功的版本可接着改 |
