# 05 · 实施与验收记录

2026-12-16。基线 `45ecf989`（Phase 2A/2B 规划文档），功能分支 `diverHansun/sandbox-boundary-2b`。本次只改 2B：Sandbox 只给出边界事实，授权判断交给 Permission，执行资源交还执行环境。公开 API 的变化和交接清单见 [05-api-migration](05-api-migration.md)，本页记录实施结果和验收证据。

## 5.1 合并链

| 批次 | 提交 | 范围 |
| --- | --- | --- |
| 步骤一 | `54741a34` | 路径、版本和锁绑定到选定文件系统（`fs.id`）。移除 `SandboxAdapter`、`AdapterRegistry`、`HostLocalAdapter` 和 `SandboxLease`。角色工具清单从 `core/tool-scheduler` 移到 `agents/tool-availability.ts` |
| 步骤二 | `cf9db616` | 敏感资源分类、受限搜索、Shell 与恢复目标核实 |
| 步骤三 | `a8d22b89` | 每次调用的边界复核；执行资源归属移交给执行环境（`retain`、`onReserved`） |
| 步骤四 | `8022aec1` | 修复对抗审查发现的问题，见 5.4 |
| 合入 | `b2385b41` | `Merge branch 'diverHansun/sandbox-boundary-2b'`，本地 `main` |
| 联合合入 | `2a72bbaa` | 2A 分支先在 `db186635` 合入上述 `main`，再连同 2A × 2B 联调一起合回本地 `main` |

## 5.2 对照 05-api-migration

**公开 API。** 在 `main@2a72bbaa` 的 `packages/ohbaby-agent/src` 非测试代码中检索，`SandboxAdapter`、`sandboxLease` 均为 0 处。`RunContext.environment` 取代单独的租约和执行字段，本机仍报告 `isolation: "none"`（B9 用例覆盖）。

**交给 2A B2 的 8 个兼容点。** 2A 合入后逐项核对：

| 编号 | 兼容点 | `main@2a72bbaa` 现状 |
| --- | --- | --- |
| 1 | `scheduler.ts` 的 `denylistRejection` 与旧 Shell 外部/敏感路径审批 | 已删除，0 处 |
| 2 | `confirmExternalReadPermission`、`confirmExternalWritePermission` | 已删除，0 处。工作区外普通读取在 T06、T15 通过后改为免审 |
| 3 | `directoryDeny` 旧规则扫描 | 已删除，0 处 |
| 4 | 开放工作区外普通读取的前置条件 | 敏感命中统一交给 `permission/evaluator.ts` 判断，见 Permission 验收 T05、T06、T15 |
| 5 | `tools/bash.ts` 的 `refreshPreparation → runPreflight` | `runPreflight` 已无调用方。直接调用 Bash 的硬限制保护保留，由 `bash.unit.test.ts` 的 “T09/T10 blocks … on both entry points” 覆盖 |
| 6 | `askPermission` 临时生成 `displayCommand` | `scheduler.ts` 中 0 处。脱敏展示移到 `sandbox/git.ts` 和 `permission/evaluator.ts`，规则匹配仍用原始参数 |
| 7 | `composition.ts` 的 `rewindFileAccess` | 保留入口，改为调用 `restoreAccess` 静默查询当前授权。按老板拍板的 Step C 口径，不再弹出逐项确认 |
| 8 | `ui-inprocess.ts` 四处 `metadataOnly=false` | 已删除，0 处。预览只看元数据 |

源码中 `TODO(2A-B2)` 标记已清零。

## 5.3 B1–B10 自测

| 编号 | 主要用例（路径相对 `packages/ohbaby-agent/src`） | 结论 |
| --- | --- | --- |
| B1 | `execution/workspace.integration.test.ts` “B1 isolates three copies of one path…”；`execution/local.integration.test.ts`、`execution/process.integration.test.ts` 缺少执行能力时在宿主回退前停止 | 通过 |
| B2 | `sandbox/manager.unit.test.ts` “B1/B2 binds versions, leases and pending locks to a filesystem…”；`resources.unit.test.ts` | 通过 |
| B3 | `sandbox/manager.unit.test.ts` 两例：目标盘符、家目录、分隔符和大小写；无权访问不当作不存在 | 通过 |
| B4 | `sandbox/operations.integration.test.ts` 两例（按元数据分类不读正文、枚举前排除子树）；`sandbox/manager.unit.test.ts` 按轮次复核根目录 | 通过 |
| B5 | `sandbox/operations.integration.test.ts` 三例；`preparation.integration.test.ts` “B5 bounds admission retries…”；`files.scheduler.integration.test.ts` “B5 rechecks a removed additional workspace…” | 通过 |
| B6 | `sandbox/manager.unit.test.ts` 两例：按会话隔离子作用域，替换后旧检查失效 | 通过 |
| B7 | `sandbox/operations.integration.test.ts` “B7 never uses local output exemption for remote names”；`session-storage.scheduler.integration.test.ts` | 通过 |
| B8 | `execution/process.integration.test.ts` “B8 releases the original job reference…”；`shell-jobs/registry.unit.test.ts` “B8 returns the reserved resource once…” | 通过 |
| B9 | `sandbox/manager.unit.test.ts` 两例：无适配器核实 cwd，冻结已核实绑定 | 通过 |
| B10 | `sandbox/operations.integration.test.ts` 三例：`cp`、重定向和脚本逐项记录；Git 选择器不当路径；移除工作区后重报覆盖 | 通过 |

## 5.4 2A × 2B 联合验收

下表按测试名核对 [04](04-test-and-acceptance.md#2a--2b-联合验收) 十四组场景的对应用例。T 编号对照 [2A 验收](../../2026-12-16-permission-policy/improve-1/05-implementation-acceptance.md)。

| 组 | 主要用例 | 说明 |
| --- | --- | --- |
| 1 先读后写 | `files.scheduler` “T05 T06 T15 external reads do not grant writes”（default、auto-review）；`bash-tool-scheduler` “reads ordinary external files without any grants” | 通过 |
| 2 普通拒绝与强制限制 | `tool-scheduler-permission` “skips ordinary deny and preserves validation in full access”；`permission-lifecycle` “bypasses session deny only while Full Access is selected” | 通过 |
| 3 目标与授权一致 | `permission/exact.unit.test.ts` T03/T05/T08；`permission-lifecycle` T04 T10 | 通过 |
| 4 本机恢复与撤销 | `restore.integration.test.ts` 六个 T16 用例；`ui-persistent.integration.test.ts` T16 双向恢复；本次浏览器实测（5.6） | 通过，按 Step C 简洁交互 |
| 5 主/附加工作区同权 | `files.scheduler` B5；多工作区来源只用夹具 | 通过（夹具） |
| 6 Bash 与文件工具同权 | `bash-tool-scheduler` “combines the external target with Bash…” 及外部读免审 | 通过 |
| 7 只有 Permission 记住授权 | `files.scheduler` “T03 T05 shares one exact external write across agents, never the directory, a fork, or a restart” | 通过 |
| 8 授权和上下文分别失效 | 同上用例的 Fork、重启分支；`session-storage` “ordinary reads need no grant before or after context rebuild” | 通过 |
| 9 仓库执行与 Git | `bash-tool-scheduler` T07 系列五例（三档首推、推送地址复核、临时远端） | 通过，只用模拟环境，未实际推送 |
| 10 移除使用中的附加目录 | `files.scheduler` B5、`execution/process` B8 | 通过（夹具），阶段 3 接入真实目录选择后复跑 |
| 11 排队和等待审批 | `preparation.integration.test.ts` 冻结等级与释放锁/名额用例；`bash-tool-scheduler` “T07 T08 T11 rechecks uncovered test…” | 通过 |
| 12 角色限制与审批分开 | `files.scheduler` “joint 12 enforces subagent tool availability independently of Full access” | 通过 |
| 13 敏感资源与受限搜索 | `session-storage` “T06/T15 checks sensitive origins before all seven builtins…”；`sandbox/operations` B4 | 通过 |
| 14 Shell 静态禁止规则 | `bash.unit.test.ts` “T09/T10 blocks … on both entry points”；`bash-tool-scheduler` “T09 T10 T12 does not fall back…” | 通过 |

## 5.5 对抗审查收口

Sandbox 分支经过多轮 Claude Opus 对抗审查，`8022aec1` 一次收口：

- 准入复核最多重试三轮，身份校验不再依赖文件版本。不支持的写入提前拒绝。
- 取消和启动失败时保留调用归属，执行资源只归还一次。
- Git 元数据查询限定范围，跟踪外部写入和删除远端分支的 refspec。
- 审批展示的脱敏文本与规则匹配输入分开，脱敏命令只能单次批准。

修复后的定向与全量结果记在 [05-api-migration 的对抗审查修复后验证](05-api-migration.md#对抗审查修复后的验证)。2A 合入时又补了跨模块问题，记在 Permission 验收。

## 5.6 主分支实测

**协调方在 `main@2a72bbaa` 的门禁结果**：`pnpm typecheck`、`pnpm build` 通过，定向 717 项、`unit` 6,906 项、`contract` 658 项、`integration` 3,241 项全部通过。

**本次复跑**（macOS，Node v24.20.0，临时 `CODEX_HOME`）：

- [04](04-test-and-acceptance.md#当前可复跑的基线) 列出的基线命令：15 个文件、226 项通过。
- 扩展定向（`sandbox/`、`execution/`、`shell/`、`shell-jobs/`、`permission/`、`core/tool-scheduler/`、Bash、文件与会话存储调度、`services/file-history/`、`restore-plan` 和 `bash-tool-scheduler` 集成）：59 个文件通过、3 个跳过；1,030 项通过、8 项跳过。跳过项为原生 Windows 专用用例。

**编译产物视觉复测。** 用 `main@2a72bbaa` 的构建产物（dist 于合并后 21:46 构建）在隔离临时目录启动 `ohbaby serve`，随机端口，伪造模型，用 Orca 内置浏览器走查。工作区内写入零弹卡、工作区外写入可拒绝且目录保持空、Rewind/Undo 恢复文件，均通过。逐项记录见 [Permission 验收 5.5](../../2026-12-16-permission-policy/improve-1/05-implementation-acceptance.md#55-主分支内置浏览器视觉复测)。

## 5.7 未覆盖的范围

以下各项本次没有运行，不能视为已验收：

- **原生 Windows。** 只用模拟 Windows 路径规则（B3），原生 Windows 用例在 macOS 跳过。
- **SSH 和远端执行环境。** 生产环境尚无 `workspaces()`、`retain()` 实现。远端目标、引用计数和晚到归还只在夹具中验证。
- **真实多工作区 UI。** 第 5、10 组只用夹具。阶段 3 接入工作区选择后要用真实界面复跑。
- **系统级隔离。** 本机仍报告 `isolation: "none"`。预检只能检查能识别的操作，不能约束脚本运行时的任意读写。
- **TUI 手工交互。** 本次没有手工操作 TUI。

## 5.8 复审收尾精修补充记录（2026-12-16 – 2026-12-17，`main@78509a97`）

### 第一批修复（`f391119a` → `bd25b606`）

| 编号 | 合入主分支后的行为 |
| --- | --- |
| P-Other-2 | 解析凭据路径的别名时遇到权限不足（`EACCES`）或符号链接循环（`ELOOP`），跳过无法解析的别名，继续检查原始路径和其他凭据路径。 |
| P-3 | 按路径分段识别 `.ohbaby`，保护嵌套目录和工作区外的 `.ohbaby`，保留会话存储和技能目录的既有例外。 |
| P-4 | Git 读取检查覆盖 `diff`、`log` 的路径参数、`commit -F<file>` 和 `--file` 指定的文件，以及 `--pathspec-from-file` 指定的路径清单。 |
| P-5 | `-c` 或环境变量可能覆盖 Git 配置，镜像推送也可能扩大目标范围。遇到这些情况，拦下自动放行的推送，要求用户审批。 |

### 第二批修复（`c5a47650` → `78509a97`）

- 将 `tool-results-read.ts`、`inspectFileAccess` 和 `reviewFileAccess` 迁入 `sandbox/`，由沙箱统一检查工具结果和文件访问范围。
- Grep 原本只搜索单个文件。若持锁复核发现目标变成目录，重试时通过 `expandedSearch` 保留范围变化，递归搜索前须单独确认。
- 移除 `checkDirectShell`，Bash 执行必须绑定对应的授权。`beforeSpawn` 在启动进程前复核边界，发现变化统一抛出 `AdmissionChangedError`，由调度器重新检查。
- 按 Git 子命令识别参数，避免将同名选项一律当作文件路径。通过 `git config --bool` 解析远端的 `mirror` 设置。
- 移除旧字段 `askPattern`，同步更新 `05-api-migration.md`。

Claude Opus-5.5（High）对 `c5a47650` 的只读对抗审查结论为 **PASS with minor notes**，没有 P0 问题。唯一的 P1 备注不阻塞验收。极少数情况下，边界恰好在 `beforeSpawn` 复核时发生变化，调度器会重试，但被中止的那次尝试仍会留在 `shell-jobs` 的失败列表中。

### 主分支全量回归（`main@78509a97`）

`pnpm typecheck` 和 `pnpm build` 均通过。三组测试合计 **10,849 项通过，13 项跳过，0 项失败**。

| 测试 | 通过 | 跳过 | 失败 |
| --- | ---: | ---: | ---: |
| unit | 6,921 | 0 | 0 |
| contract | 658 | 0 | 0 |
| integration | 3,270 | 13 | 0 |
