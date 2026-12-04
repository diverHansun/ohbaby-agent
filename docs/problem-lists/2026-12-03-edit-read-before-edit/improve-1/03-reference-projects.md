# 参考项目怎样处理先读后改

2026-12-04 对照了 `code-cli/` 下的本地源码、测试和 Git 历史。`claude-code/` 是社区复原项目，下文只描述这个检出版本。各表中的源码路径相对相应项目的根目录。

## 3.1 共识与分歧

这些项目都没有让模型从上次读取结果中抄出毫秒时间戳，再把它作为写入参数传回来。需要比对版本的工具自己记。是否强制先读，各家有不同选择。

| 项目 | 局部改已有文件 | 整份覆盖已有文件 | 源码或测试入口 |
|---|---|---|---|
| Claude Code 社区版本 | 检查读取记录，成功后刷新 | 同样检查并刷新；允许先读一段再写 | `packages/builtin-tools/src/tools/FileEditTool/FileEditTool.ts:449`、`FileWriteTool/FileWriteTool.ts:282`（同一 tools 目录） |
| ZCode | 检查记录和版本，再匹配旧文本 | 同样检查；测试明确允许主动只读一段后整份覆盖。读取结果被 token 上限截断时拒绝 | `apps/zcode-cli/packages/core/src/tool/handlers/{edit,write}.ts`；`apps/zcode-cli/packages/core/tests/write-tool-contract.test.ts:191`、`:273` |
| MiniMax 桌面版 | 允许直接编辑；原来有有效记录时才随编辑刷新 | 必须有当前会话的版本记录；新文件直接写，写成功后更新记录 | `packages/agent-tools/src/desktop/local-pi-tools.ts:317`、`:375`；`packages/agent-tools/src/shared/file-read-ledger.ts` |
| DeepSeek Harness | 默认用工具说明提醒先读；开启可选策略后才强制 | 启用策略时，没观察过目标只允许新建，读过现有文件才允许按版本覆盖 | `packages/bundle/base/cordis.patch.yml:302`；`packages/fs/fs-observation-policy/src/index.ts:62` |
| OpenCode | 锁内读当前文件，匹配旧串；现行版本没有先读检查 | 允许新建或直接覆盖 | `packages/core/src/tool/plugin/edit.ts:284`、`packages/core/src/tool/plugin/write.ts:18`、`packages/core/src/file-write.ts:91` |
| Pi | 同路径的修改排队，读当前内容，精确匹配优先；部分空白和标点差异也能匹配 | 同路径排队，直接写 | `packages/coding-agent/src/core/tools/{edit.ts:158,edit-diff.ts:250,write.ts:66,file-mutation-queue.ts:51}` |
| Kimi | 匹配旧文本，找不到时提示重新读 | Write 的说明要求先读，执行函数允许直接覆盖 | `packages/agent-core-v2/src/app/edit/editService.ts:14`；`packages/agent-core-v2/src/agent/tools/os/write/{write.md:5,writeTool.ts:108}` |
| Codex | 采用 `apply_patch`。Update 用补丁上下文匹配当前文件，没有会话读取记录要求 | Add 对已有路径也能覆盖，仓库有相应测试 | `codex-rs/apply-patch/src/file_update.rs:25`、`codex-rs/apply-patch/tests/suite/tool.rs:308` |

## 3.2 哪些细节影响 ohbaby 的选择

**分页和整份覆盖。** ZCode 的测试把第二行读出来，随后用一行新内容替换了整个文件。这个例子说明“读过当前版本”和“看过准备删掉的每一行”是两个不同的承诺。ohbaby 的既定要求允许分页读。若允许分页后使用 `write`，工具说明应提醒模型，改几行优先用 `edit`。无需为局部编辑追踪行区间。

**Bash 读文件。** ZCode 识别部分简单的 `cat`、`head`、`tail`、`sed -n` 和 `grep` 命令，放弃管道、重定向和被截断的 stdout。它在命令结束后重新读文件，有记录时跳过回填。一次 grep 命中可对应整份文件记录；命令结束到工具回读之间，文件也可能换版。ohbaby 可以借鉴白名单。登记哪个版本，仍需用自己工具实际观察到的事实来判断。Claude Code 社区版本的 Bash 模拟 `sed` 写后会刷新记录，普通 `cat` 没有对应的授予逻辑。源码见 ZCode 的 `apps/zcode-cli/packages/core/src/tool/handlers/{bash-read-file-sources,bash-read-file-state}.ts` 和 Claude Code 社区版本的 `packages/builtin-tools/src/tools/BashTool/BashTool.tsx:533`。

**读不了的旧文件。** 两种已有实践值得区分。ZCode 的 Write 读取目标，只有文件不存在才走新建分支。MiniMax 桌面版先观察普通文件的版本，即使之后因格式等原因没能显示正文，也能在下次覆盖时检查版本。前者容易解释，后者保留替换旧编码文件的能力。两种做法都没有支持“只要读不了，就可以不校验直接覆盖”这条推论。源码见 ZCode 的 `apps/zcode-cli/packages/core/src/tool/handlers/write.ts:107` 和 MiniMax 的 `packages/agent-tools/src/desktop/local-pi-tools.ts:223`。

**版本和并发。** DeepSeek Harness 的可选策略直接使用文件系统给出的版本，本地实现使用设备号、inode、大小以及纳秒级 mtime、ctime。ohbaby 的分页读取已经使用相同字段。DeepSeek 新建时用硬链接发布，如果同名文件已出现就失败；覆盖已有文件则在进程内的锁里校验版本。后者仍有外部程序在校验后改文件的时间窗口。默认关闭策略的项目笔记提到比较过基准测试，未列数字或具体优劣。源码见 `packages/fs/fs-local/src/fsio.ts:75`、`:656`、`packages/fs/fs-local/src/index.ts:276` 和 `.agents/notes/implemented/feature/2026-10-29-shipped-fs-mutation-defaults.md`。

**会话状态。** ZCode 的子代理使用新运行时；Claude Code 社区版本根据启动方式决定是否复制父代理记录，也会从对话历史恢复部分状态。它的默认缓存是 100 条、25 MiB。其编辑和写入执行层有正文兜底分支，但要求记录里的 offset 和 limit 均未设置，普通文本 Read 的默认 offset 为 1；Write 的预检还会在修改时间前进时提前拒绝。ohbaby 的父子隔离、重启后重新读和版本变化就重读，都是本项目的取舍。源码见 Claude Code 社区版本的 `src/utils/fileStateCache.ts:17`、`src/screens/REPL.tsx:2371`、`packages/builtin-tools/src/tools/AgentTool/runAgent.ts:384` 和同目录下的 `FileReadTool/FileReadTool.ts:512`、`FileWriteTool/FileWriteTool.ts:206`。

**OpenCode 的历史。** `76a141090e` 于 2026-04-16 删除 FileTime 检查。父提交的 `packages/opencode/src/tool/edit.ts:99` 仍同时做读取记录检查和旧文本匹配。hashline 提交 `5a7f03a384` 属于独立实验分支，不在删除提交的祖先链上。删除提交没有说明动机，不能据此认定 hashline 取代了读取检查。

## 3.3 对本轮讨论的影响

- 把版本留给工具，保留 `old_string` 匹配。前者能发现读取之后文件其他位置也变了，后者能判断本次替换是否找对位置。
- 新建、整份覆盖、局部修改分别说明。自己刚写好的版本可支持连续编辑；其他代理或编辑器改过后要重新读。
- Bash 是少数项目专门适配的入口。命令是否运行成功、输出里是否有文件内容、输出对应哪个文件版本，都影响它能否算作一次读取。
- 快照恢复、缓存正文、内容哈希和换用补丁协议各自解决其他问题。本轮的版本检查可以复用现有分页工具，毋须引入这些机制。
