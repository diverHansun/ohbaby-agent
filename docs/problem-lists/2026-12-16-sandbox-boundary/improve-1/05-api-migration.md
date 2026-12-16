# 2B 执行边界迁移与交接

实施分支为 `diverHansun/sandbox-boundary-2b`，基于 `45ecf989`。本次只改 2B。步骤一 `54741a34` 统一目标、路径、版本、锁和角色工具可用性。步骤二 `cf9db616` 引入敏感资源、受限搜索、Shell 和恢复检查。步骤三 `a8d22b89` 完成执行前复核和执行资源移交。第四步修复对抗审查发现的复核、审批展示和 Git 预检问题。

## 公开 API 迁移

包根通过 `src/index.ts` 重导出 `src/sandbox/index.ts`。两个入口均移除 `SandboxAdapter`、`SandboxAdapterId`、`SandboxAdapterHandle`、`SandboxAdapterError`、`SandboxCreateOptions`、`AdapterRegistry`、`HostLocalAdapter` 和 `SandboxLease`。调用端删除适配器注册、`adapterId`、`acquire()` 和配对的 Sandbox 释放逻辑。

- `SandboxManager.createContext(scope, { workdir, files })` 通过目标核实目录。`SandboxManager.prepare(scope, files)` 返回 `SessionBoundary`，只提供目录、命令上下文与边界能力。销毁目录上下文后，旧调用的 `assertCurrent()` 失效。
- 运行时通过 `SandboxManagerPort.prepare(scope, execution)` 获取 `SessionEnvironment`。这是 `SessionBoundary` 与 `ToolExecutionEnvironment` 的组合。`RunContext.environment` 替代单独的 `sandboxLease` 和 `execution`。未指定目标可用 `localExecution`，显式目标须提供完整的 `fs`、`search`、`process`。本机仍报告 `isolation: "none"`。
- `ToolExecutionEnvironment.retain?()` 返回归还本次引用的函数，可异步完成。无常驻资源时可以省略。Run、调度器内的工具执行和 Bash 任务分别持有各自的引用。Bash 通过 `onReserved` 把归还责任交给 ShellJobRegistry。预留前失败由 Bash 归还，预留后失败和后台任务清理由注册表负责。文件互斥仍使用独立的 `ResourceLease`。
- `src/agents/tool-availability.ts` 的 `isToolAvailableToAgent(tool, tools, isSubagent)` 同时用于列举与调用。子代理不能调用 `agent` 或 `history`，即使处于 Full access。

目前生产环境没有提供 `workspaces()` 或 `retain()` 的实现。多工作区选择、引用计数及旧任务晚到归还只在夹具中验证。阶段 3 和 SSH 后端接入时仍需用真实目标验收。

## 交给 2A B1/B2 的接口

以下路径相对于 `packages/ohbaby-agent/src`。所有范围和事实都属于本次调用，执行完成后丢弃。Sandbox 不登记一次批准或会话授权。

| 入口 | 调用方使用方式 |
| --- | --- |
| `execution/types.ts` | `WorkspaceFiles.id` 标识文件系统。本机为 `local`，同一文件系统跨目录和重连共用同一个值。`fs.paths` 提供 `platform`、`home` 与 `caseSensitive`。文件工具用 `resolveToolPath` 展开用户目录。Shell 只在解析语法时展开。锁使用 `resourcePathFor(environment)`，锁键不能拿去打开文件。 |
| `sandbox/facts.ts` | `inspectBoundary(env, inputs, shell?)` 产出 `BoundaryFacts`，逐项含操作、原始输入、词法路径、cwd、fsId、realpath、类型、身份、版本、最近已有父目录及缺失父目录、覆盖根及用途、敏感命中与强制限制。另有 Git 事实、完整性与缺失原因。保留进程内原对象用于复核。 |
| `sandbox/facts.ts` | `currentRoots(env)` 读取本次运行目录。`workspaces?()` 如提供须返回已核实的主目录和附加目录，格式为 `{ fsId, path }[]`。`coveringRoots(env, path, operation)` 按操作判断覆盖。系统区优先，已启用技能目录不授予写入。只读工具输出特例另由内建工具声明与 `verifiedToolResultsRoot` 核实。 |
| `sandbox/denylist.ts` | `sensitiveResources(fs, roots, locations?)` 使用 `fs.sensitiveLocations?.()` 或显式位置，支持配置根、数据根、实际数据库、项目配置和自定义凭据路径。`classifyResources(resources, original, realpath)` 返回 `SensitiveHit[]`，含类别、命中路径及依据，不打开正文。 |
| `sandbox/search.ts` | `ToolExecutionEnvironment.searchScope` 携带 `SearchScope { fsId, root, exclude, allowSensitive? }`。List 在读取目录前核对范围，统计、排序、分页前过滤。Glob 与 Grep 要求后端声明 `supportsFilter`。后端使用 `searchFilter(env, root)` 返回的条件，按 `caseSensitive` 匹配 `excludeNames`，与 `excludeTrees` 一起在遍历前排除目录，读取正文前再用 `allowFile` 核验候选。本机先枚举候选，再按批核验并提交允许的文件。 |
| `sandbox/preflight.ts`、`sandbox/git.ts` | `preflightSandboxShellAnalysis` 提供 `operations`、`git` 和不完整原因。`inspectGit(command, cwd, files, readGit, env)` 通过 `environment.process.readGit` 查询仓库、有效推送地址及目标引用。展示使用 `redactGit`，复核比较包含原始目标的摘要。不可确定的操作交给 2A，必要目标查询错误停止。 |
| `sandbox/facts.ts`、`shell/execution.ts` | `recheckBoundary(env, previous, shell?)` 返回 `current`、变化项下标 `changed`、覆盖变化下标 `coverageChanged`、`gitChanged` 和 `valid`。复核比较文件与父目录身份、真实路径、覆盖根、敏感命中、强制限制和 Git 目标。兄弟调用提前建好缺失目录时，原父目录身份必须仍一致。内容版本由 Edit 等工具检查。调度器最多尝试三轮。Shell 应用 `shellExecution.review()` 刷新目标。排队发生变化时，调度器释放锁和名额再判断。`beforeSpawn` 在预留任务后最后复核。若授权已不覆盖当前目标，先放弃本次启动并释放资源，再由调度器在同一轮数上限内重试。 |
| `services/file-history/restore.ts` | `planRewindFiles` 和 `planUndoFiles` 默认只查历史、日志与元数据。`applyFilePlan` 第六参为同步 `confirmed(item, "execute" \| "compensate")`，只查询已确认的范围。先核对全部候选、备份与版本再开始首次变更。`RewindFile.afterVersion` 记录实际写后版本，失败按已执行项逆序补偿。 |

## 2A 与 2B 联调后的调用约定

- 文件工具用 `fileAccess` 声明操作类型。Sandbox 的 `inspectFileAccess` 解析目标并核实会话工具输出目录，`reviewFileAccess` 复核目标，`authorizedFiles` 限定执行范围。Scheduler 只传递工具声明和复核结果，负责排队、加锁与重试。
- Grep 从单文件变为递归搜索时，Sandbox 标记 `expandedSearch`。Permission 在普通两档要求重新确认目录，确认仅对本次调用生效。Full access 沿用原策略。
- Bash 启动前由 `consumeShell` 消费本次调用绑定的一次性授权。直接调用 `execute` 缺少授权时停止。Sandbox 的预检结果不再返回 `askPattern`，审批规则统一由 Permission 管理。
- Git 执行环境需支持 `config --bool --get remote.<remote>.mirror`。Git 负责归一化布尔值，配置无效时停止预检。

## 2A B2 删除的兼容点

1. `core/tool-scheduler/scheduler.ts` 的 `denylistRejection` 及旧的 Shell 外部路径和敏感路径审批。切换到逐项事实后由 Permission 分开判断静态禁止规则和敏感访问。
2. 同文件的 `confirmExternalReadPermission`、`confirmExternalWritePermission` 以及旧的局部读写环境。T06、T15 通过后才切换工作区外普通读取免审。当前审批不会写入可信根。
3. 同文件的 `directoryDeny` 旧规则扫描由 Permission 下发的搜索范围和排除条件接管。等级快照与逐项重审由 2A 一并切换。
4. **开放工作区外普通读取的前置条件**。Read、Write、Edit、View Image 和 List、Glob、Grep 显式指定的敏感目录起点，都须把 `classifyResources` 对词法路径与真实路径的命中交给 Permission 判断。当前只有边界事实和搜索过滤，不能因此提前放开普通外部读取。单次权限随调用结束失效。已删除无生产调用方的 `scopedEnvironment` 和 `ExecutionScope`，待 2A B2 按实际协议接入。
5. `tools/bash.ts` 的 `refreshPreparation` 仍调用 `runPreflight` 执行静态拒绝。2A B2 将拒绝规则迁到 Permission，保留直接调用 Bash 的保护。
6. `core/tool-scheduler/scheduler.ts` 的 `askPermission` 暂时生成 `displayCommand`。本次同步调整 `permission/types.ts` 和 `permission/manager.ts` 的展示接口。规则匹配及生成使用原始参数和分析结果。需要脱敏的命令仅支持本次批准，卡片名称、参数和展示模式使用脱敏副本，不能将它写入会话规则。2A B2 接管审批展示后移除此兼容处理。
7. `adapters/ui-runtime/composition.ts` 的 `rewindFileAccess` 在无活动 Run 时仍查询本机目录和旧权限。2A B2 改为针对恢复目标和补偿目标逐项确认。
8. `adapters/ui-inprocess.ts` 有四处 `metadataOnly=false`。执行时的 `undoRewindInternal → planUndoFiles`、`rewindSessionInternal → planRewindFiles` 以及预览时的 `previewRewind → planRewindFiles`、`checkUndoRewind → planUndoFiles` 均暂时保留普通文件哈希冲突预览。敏感文件仍只查元数据。2A 接入确认后删除四处参数，并验证双向恢复、条件删除与失败补偿。

以上为 `TODO(2A-B2)` 交接清单。阶段 3 仍需接入真实工作区选择来源，2A × 2B 的十四组联调及真实 SSH 验收另行执行。脚本运行中的任意读写、检查与操作之间的全部竞态不在本机预检可保证的范围内。

## 本地验证

下列命令在仓库根目录用 zsh 执行。全量回归使用空的临时 `CODEX_HOME`，避免加载本机额外技能。CLI 集成套件会重建共享 dist，类型检查需避开重建窗口。

```sh
pnpm install --frozen-lockfile
base=(packages/ohbaby-agent/src/{sandbox/,execution/,tools/session-storage.scheduler.integration.test.ts,tools/files.scheduler.integration.test.ts,core/tool-scheduler/resources.unit.test.ts,core/tool-scheduler/preparation.integration.test.ts,tools/utils/file-locks.unit.test.ts,adapters/ui-runtime/host-local-environment.unit.test.ts})
pnpm exec vitest run "${base[@]}" packages/ohbaby-agent/src/{shell/,agents/registry.unit.test.ts}
pnpm exec vitest run "${base[@]}" packages/ohbaby-agent/src/{shell/analysis/,services/file-history/,tools/glob-cleanup.contract.test.ts,tools/glob.unit.test.ts,tools/grep.unit.test.ts,tools/list.unit.test.ts,core/tool-scheduler/scheduler.unit.test.ts,adapters/ui-persistent.integration.test.ts} tests/integration/core/bash-tool-scheduler.integration.test.ts
export CODEX_HOME="$(mktemp -d)"
pnpm exec vitest run "${base[@]}"
pnpm exec vitest run "${base[@]}" packages/ohbaby-agent/src/{tools/bash.unit.test.ts,shell-jobs/,core/tool-scheduler/scheduler.unit.test.ts} tests/integration/adapters/ui-runtime/{admission,bash-cleanup}.integration.test.ts tests/integration/core/bash-tool-scheduler.integration.test.ts packages/ohbaby-agent/src/{services/file-history/restore.integration.test.ts,shell/} tests/integration/core/{context-improve-4-1,lifecycle-tool-scheduler}.integration.test.ts tests/integration/shell-tools/bash-binding.integration.test.ts --maxWorkers=4 --minWorkers=1
pnpm typecheck
pnpm test:unit
pnpm test:contract
pnpm test:integration
```

- 第一步类型检查通过，定向 343 项通过。第二步类型检查通过，定向 500 项通过。
- 第三步类型检查通过，04 所列定向套件 14 个文件、177 项通过。扩展定向 771 项通过，8 项为 Windows 专用用例，在 macOS 跳过。
- B1–B3、B9 见 `sandbox/manager.unit.test.ts`、`execution/{workspace,local,admission}.integration.test.ts` 和资源锁套件。B4–B7、B10 见 `sandbox/operations.integration.test.ts`、`tools/{session-storage,files}.scheduler.integration.test.ts`、Shell 与调度器准备套件。B8 见 `execution/process.integration.test.ts`、`shell-jobs/` 和 `bash-cleanup.integration.test.ts`。各场景复用套件，数量不累加。
- 全量单测 508 个文件、6,856 项通过，契约 42 个文件、657 项通过。用 Node 直接导入构建后的 `packages/ohbaby-agent/dist/index.js`，核实新导出、已移除的适配器、`local` 身份、`none` 隔离声明和无租约边界。
- 全量集成 287 个文件、3,173 项通过，13 项跳过。10 项要求原生 Windows，2 项仅在 SQLite 参数组运行，1 项要求显式设置 `OHBABY_RUN_BACKGROUND_LONG=1`。Web 测试环境报告 Canvas 未实现提示，相关断言通过。
- 早期回归曾受本机额外技能和 dist 重建影响。隔离技能目录、避开重建后通过。旧 Bash 测试中更换 cwd 和启动前缀后继续启动的预期已按 2B 约定调整，另保留绑定不变且伪造参数无效的正例。重审复用原解释器和语法分析，刷新路径、Git 与启动绑定。修正后再次跑完全量回归。

### 对抗审查修复后的验证

使用上面的临时 `CODEX_HOME`，在仓库根目录执行以下定向命令。

```sh
pnpm exec vitest run packages/ohbaby-agent/src/{sandbox/,execution/,shell/,shell-jobs/,permission/,core/tool-scheduler/,tools/bash.unit.test.ts,tools/files.scheduler.integration.test.ts,tools/session-storage.scheduler.integration.test.ts} tests/integration/core/bash-tool-scheduler.integration.test.ts --maxWorkers=4 --minWorkers=1
```

- 定向 925 项通过，8 项跳过。Git 用例以夹具核对目标路径和推送引用，并以本机只读查询验证命令与宿主的跟踪变量不会落盘。没有实际推送。
- 调度器用例覆盖日志追加期间的 Read、Write、Bash，三轮重规划上限，设备读写，审批展示，以及并发调用和取消后重建。B1、B8 见 `execution/{local,process}.integration.test.ts`。
- 全量集成 288 个文件通过，3,207 项通过，13 项跳过。跳过条件与第三步相同。
- `pnpm typecheck` 通过。`pnpm test:unit` 508 个文件、6,857 项通过。`pnpm test:contract` 42 个文件、657 项通过。变更的 TypeScript 文件通过 ESLint 和 Prettier 检查。
