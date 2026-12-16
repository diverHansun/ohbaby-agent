# 05 · 实施与验收记录

2026-12-16。基线 `45ecf989`（Phase 2A/2B 规划文档），功能分支 `diverHansun/permission-policy-2a`，中途合入 2B 的本地 `main@b2385b41`。本次按 [02](02-optimization-plan-and-change-scope.md) 把每次调用的权限判断收拢到 Permission，并在 Web 和 TUI 只展示两档等级。Auto-review 的界面选项、工具行提示和真实审核请求属于 `improve-2`，不在本次验收范围内。

## 5.1 合并链

| 提交 | 范围 |
| --- | --- |
| `ad151058` | 每次工具调用冻结已核实的根会话等级 |
| `758fe44e` | SDK 暴露后端给出的审批选项；Rewind/Undo 计划确认初版（后被 `41f17f42` 收回） |
| `1ef8c24d` | 强制冻结根会话归属；区分恢复确认 |
| `db186635` | 合入 `main@b2385b41`（2B Sandbox），恢复确认绑定到已核实的计划条目 |
| `62fafffa` | 记住的授权绑定到确切目标和命令，显式审批优先 |
| `c8c85c78` | 每次调用的 Policy 统一到 `src/permission/`，主、子代理共享授权，恢复前核验文件 |
| `732f4046` | 统一凭据脱敏，收紧 Policy 边界情况 |
| `596517f3` | Web/TUI 展示两档等级，审批按钮按后端给出的顺序排列 |
| `41f17f42` | 按老板拍板，Rewind/Undo 保持原有简洁弹窗，只保留后端无感校验 |
| `2a72bbaa` | `Merge branch 'diverHansun/permission-policy-2a'`，合回本地 `main` |

## 5.2 架构解耦

- **Tool Scheduler 变薄。** `scheduler.ts` 在 `db186635` 为 2,974 行，到 `main@2a72bbaa` 为 2,013 行。`git diff --numstat db186635..2a72bbaa` 为 +168 / −1,129，净减 961 行，主要发生在 `c8c85c78`。任务说明给出的 965 行与本次实测相差 4 行，差异来自统计起点不同。如果从 2B 合入点 `b2385b41` 算起，非测试代码净减 909 行。
- **策略统一收口到 `src/permission/`。** 新增 `permission/shell.ts`（251 行），`evaluator.ts`、`manager.ts`、`matcher.ts`、`state.ts` 承接原先散落在调度器里的判断。`scheduler.ts` 中的 `denylistRejection`、`confirmExternalReadPermission`、`confirmExternalWritePermission`、`directoryDeny` 和 `displayCommand` 生成逻辑都已为 0 处。调度器不再自己维护允许/拒绝名单，也不再扫描会话规则。
- **角色工具清单迁回 `agents/`。** `SUBAGENT_DISABLED_TOOLS` 和 `isToolAvailableToAgent` 从 `core/tool-scheduler` 移到 `agents/tool-availability.ts`（`54741a34`），列举和调用共用同一判断。旧 Agent 权限声明只给提示，不改变工具可用性（`agents/manager.unit.test.ts`）。

## 5.3 T01–T16 验收对照

路径相对 `packages/ohbaby-agent/src`，`tests/` 开头的为仓库根目录下的集成测试。

| ID | 实测位置与结果 | 结论 |
| --- | --- | --- |
| T01 | `adapters/ui-inprocess/subagent-instance-control.integration.test.ts` “uses live root settings after parent completion”：两种会话管理方式 × default、full-access 四组。主轮次结束后子代理按根会话当时的等级执行，Full access 下零审批 | 通过 |
| T02 | `core/tool-scheduler/preparation.integration.test.ts`：降档后等待资源仍保持 Full access、获批后复核目标仍保持原等级、复用子代理在同批中途切档时逐调用冻结、父会话变化后停止 Full access 调用 | 通过 |
| T03 | `permission/exact.unit.test.ts` T03/T05/T08 绑定真实目标、操作、文件系统和 cwd；`tools/files.scheduler.integration.test.ts` “T03 T05 shares one exact external write across agents, never the directory, a fork, or a restart” | 通过 |
| T04 | `permission/permission-lifecycle.unit.test.ts` “isolates sibling waits and forgets child grants on root deletion” 及 T04 T10 用例；`scheduler.unit.test.ts` “permission ownership at tool admission”（伪造 owner/source、取消、变化） | 通过 |
| T05 | `exact.unit.test.ts`；`files.scheduler` “T05 T06 T15 external reads do not grant writes”；`tests/integration/core/bash-tool-scheduler.integration.test.ts` 外部普通读免审 | 通过 |
| T06 | `tools/session-storage.scheduler.integration.test.ts` “T06/T15 checks sensitive origins before all seven builtins…”；`scheduler.unit.test.ts` 敏感路径在 Full access 免审、普通档与命令合并审批。浏览器实测 `.env` 只有 Allow once / Reject（5.5 第 2 项） | 通过 |
| T07 | `bash-tool-scheduler` 五个 T07 用例：三档下仓库命令与首次推送、推送地址获批后复核、声明 allow 仍逐次确认推送、临时远端须审核。只用模拟环境，未实际提交或推送 | 通过 |
| T08 | `exact.unit.test.ts` T03/T05/T08；`bash-tool-scheduler` “T07 T08 T11 rechecks uncovered test without extending report approval”；`preparation.integration.test.ts` 新增 deny 后释放未变文件与并发名额 | 通过 |
| T09 | `tests/integration/core/tool-scheduler-permission.integration.test.ts` “skips ordinary deny and preserves validation in full access”；`tools/bash.unit.test.ts` “T09/T10 blocks … on both entry points”；`tests/integration/shell-tools/analysis-permission.integration.test.ts` | 通过 |
| T10 | `exact.unit.test.ts` “T10 explicit approval wins over host allows”；`permission-lifecycle` T04 T10 逐条复核同根请求；`bash-tool-scheduler` T07 T10 | 通过 |
| T11 | `bash-tool-scheduler` 以 auto-review 输入的 T07 T11、T07 T08 T11 用例；免审操作不进入审核，只用模拟结果 | 通过（仅 Policy 层） |
| T12 | `permission/evaluator.unit.test.ts` “T12 masks only the credential in the card and review summary”；`bash-tool-scheduler` “T09 T10 T12 does not fall back on denial, error, cancellation or late approval” | 通过 |
| T13 | `ohbaby-sdk` `permission-level.unit.test.ts`、Web `PermissionPolicyControl.unit.test.tsx`（未知等级原样展示）与 `ApprovalPanel.unit.test.tsx`（按后端顺序）、TUI `permission-dialog.unit.test.tsx`、`adapters/ui-inprocess.contract.test.ts` “rejects unoffered choices…”。浏览器实测两档菜单与按钮顺序（5.5 第 1、3 项） | 通过 |
| T14 | `agents/manager.unit.test.ts` “warns only for configured legacy permissions without changing tool availability”；`skill/tool.unit.test.ts` 子代理按冻结等级使用本地规则 | 通过 |
| T15 | `session-storage.scheduler` T06/T15；`files.scheduler` T05 T06 T15；搜索排除的底层由 2B `sandbox/operations.integration.test.ts` B4 覆盖 | 通过 |
| T16 | `services/file-history/restore.integration.test.ts` 六个 T16 用例（重建后用新计划 Undo 删除、`.env` 双向恢复不预读正文、手动改过的新建文件不删、最后一项敏感文件被替换时首项零写入等）；`adapters/ui-inprocess/restore-plan.unit.test.ts`；`adapters/ui-persistent.integration.test.ts` 无活动 Run 的双向恢复；`tests/unit/adapters/ui-runtime/composition.unit.test.ts` 只有 Full access 下恢复才跳过普通 deny。浏览器实测见 5.5 第 5 项 | 通过 |

**T16 口径。** 2026-12-16 老板拍板（[问题 04.1 修订](00-discussion.md#问题-041--用户主动恢复敏感文件已确认2026-12-16-step-c-修订)）：Rewind 和 Undo 保持原有简洁弹窗，不加敏感访问、待删除或失败删除清单。`41f17f42` 收回 `758fe44e` 引入的确认门：去掉 `confirmed` 字段、`REWIND_CONFIRMATION_REQUIRED`、Undo 计划预览，SDK、Server、JSON-RPC、OpenAPI 和 Web 传输层的恢复契约回到改造前。后端保留的无感校验：只用元数据预览；只删除本会话新建、仍在工作区、版本一致的文件；首个变更前在锁内核验全部候选；补偿时核对写后身份和版本；Rewind 的批准不覆盖 Undo；按计划哈希拒绝过期计划。

**明确排除。** `improve-2` 的 Auto-review 界面选项、工具行提示、真实模型审核请求不在本次范围内。本次 Auto-review 只作为 Policy 输入，用模拟结果验证。

## 5.4 主分支全量回归

**协调方在 `main@2a72bbaa` 的门禁结果**：`pnpm typecheck`、`pnpm build` 通过，定向 717 项、`unit` 6,906 项、`contract` 658 项、`integration` 3,241 项全部通过。

**本次复跑**（macOS，Node v24.20.0，临时 `CODEX_HOME`）：

- [04 验收方式](04-test-and-acceptance.md#验收方式)的定向命令（`permission`、`execution`、`sandbox`、`core/tool-scheduler` 目录，以及文件与会话存储调度、子代理实例控制、恢复集成、Shell 预检、Bash 单测）：33 个文件、617 项通过。该命令覆盖的文件集与协调方的 717 项定向集不同，两个数字不能直接对比。
- 2B 扩展定向（另含 `shell/`、`shell-jobs/`、`services/file-history/`、`restore-plan` 与 `bash-tool-scheduler` 集成）：1,030 项通过，8 项跳过（原生 Windows 专用）。

本次没有重跑全仓 `unit`、`contract`、`integration`，也没有跑 `pnpm test:e2e:compiled-web`。

## 5.5 主分支内置浏览器视觉复测

2026-12-16 21:54–21:59，`main@2a72bbaa`。dist 于合并后 21:46 构建，晚于合并提交。

**环境。** 在 `mktemp -d` 建立的临时根目录下准备独立的 `OHBABY_HOME`、数据库、`HOME`、`XDG_*`、日志和存储目录，删掉 `CODEX_HOME`。用 `node packages/ohbaby-cli/dist/bin.js serve --port 0 --no-open` 启动，实际端口为随机端口 53339。伪造的 OpenAI 兼容模型监听另一随机端口，按消息标记返回 `write` 工具调用。工作区预置 `.env`（虚构内容 `API_TOKEN=original-fake`），另建空的外部目录 `outside/`。用 Orca 内置浏览器操作，视口 1280×800。第一次启动时，伪造模型脚本没有找到运行时提醒之后的用户消息标记，属于测试脚本问题。修正后换新临时目录重新启动，以下结果均来自第二次。

| # | 操作 | 观察结果 | 截图 |
| --- | --- | --- | --- |
| 1 | 打开权限选择器 | 只有 `Ask for approval`、`Full access` 两项，没有 `Auto-review` | `01-permission-menu-two-levels.png` |
| 2 | 让 Agent 写工作区 `.env` | 卡片标题 “Sensitive path access requires confirmation”，只有 `Allow once`、`Reject`。点 `Allow once` 后 `.env` 变为 `API_TOKEN=changed-by-agent` | `02-env-write-allow-once-reject-only.png`、`03-env-allow-once-written.png` |
| 3 | 让 Agent 写 `outside/out.txt` | 按钮依次为 `Allow once`、`Always allow`、`Reject`。点 `Reject` 后工具结果为 `PermissionRejectedError`，`outside/` 仍为 0 项 | `04-outside-write-three-choices.png`、`05-outside-rejected-dir-empty.png` |
| 4 | 让 Agent 在工作区新建 `notes.txt` | 不弹卡片，文件直接落盘，内容正确 | `06-workspace-write-no-card.png` |
| 5 | 编辑第一条消息触发 Rewind，勾选 `Rewind files` 后确认；再点 `Undo revert` | 弹窗只有标题、“2 files changed”、`Rewind files` 复选框和 Cancel / Confirm，没有敏感或删除清单。确认后 `.env` 恢复为 `original-fake`，`notes.txt` 被删除，外部目录仍为空。点 `Undo revert` 无任何弹窗，`.env` 回到 `changed-by-agent`，`notes.txt` 重新出现。两个方向都没有审批卡片。Rewind 后模型只收到编辑后那条消息的正常请求，Undo 期间模型零请求 | `07-rewind-concise-dialog.png`、`08-after-rewind-undo-icon.png`、`09-after-undo-no-dialog.png` |
| 6 | 切到 `Full access`（确认 “Enable full access?”）后刷新 | 刷新后输入框和按钮仍显示 `Full access`。浏览器控制台共 2 条，均为 React DevTools 的 info，0 条 error 或 warning。serve 诊断日志 2 条 info，0 条 error，不含虚构凭据或 `.env` 内容 | `10-full-access-after-reload.png` |
| 7 | 清理 | 关闭浏览器标签页，执行 `ohbaby serve stop`，输出 `daemon stopped`。serve 进程已退出，端口 53339 和伪造模型端口无监听，临时根目录已删除 | — |

截图目录：`/Users/hansun025/Library/Application Support/orca/chat-scratch/eb5c3917f9881e7d9c46b32ab1e5f9e4/main-2a72bbaa-visual/`。该目录在仓库之外，属于 Orca 会话临时目录，可能会被清理。

## 5.6 未覆盖的范围

以下各项本次没有运行，不能视为已验收：

- **TUI 手工交互。** T13、T16 的 TUI 部分只有单测和进程内集成测试（`permission-dialog.unit.test.tsx`、`tests/integration/tui/main-chain.integration.test.tsx`），本次没有手工操作 TUI。
- **Auto-review 真实审核。** 只验证了 Policy 层，留给 `improve-2`。
- **原生 Windows、SSH、真实多工作区。** 附加工作区和跨设备身份只用夹具，见 [2B 验收 5.7](../../2026-12-16-sandbox-boundary/improve-1/05-implementation-acceptance.md#57-未覆盖的范围)。
- **真实 Git 推送。** T07 只用模拟环境。
- **重连、旧快照和旧服务。** 浏览器复测只覆盖了刷新。

## 5.7 复审收尾精修补充记录（2026-12-16 – 2026-12-17，`main@78509a97`）

`0dd9fcd7` 和 `539e051d` 经 `f3b63e9a` 合入主分支。随后，`78509a97` 合入沙箱修复 `c5a47650`，补齐了 Grep 重试时的审批检查。

| 编号 | 合入主分支后的行为 |
| --- | --- |
| S-3 | 命令默认免审白名单迁回 `permission/default-approval.ts`。Shell 只提供 `simpleSyntax` 等语法事实，由 Permission 判断能否免审。 |
| P-2 | 按每条包管理器任务的实际工作目录（cwd）检查 `package.json`。只有文件位于工作区内，且命令没有跨包选择参数，任务才有资格免审。 |
| S-1b | Grep 排队后在持锁状态下复核目标。单个文件变成目录时，按目录重新规划。重试时 `expandedSearch` 标记搜索范围已扩大，递归搜索须单独确认，不能记为长期授权。 |
| P-6a | Web 和 TUI 的 `Always allow` 提示统一使用 `this session (including subagents)`，明确授权在整个会话内生效，主代理和子代理共享。 |
| P-6b | Web 审批卡片在 `<ShellCommand />` 下方展示后端返回的目标摘要。若首行重复命令或 `bash(...)` 模式，就去掉首行，保留路径、远端和目标引用。 |

### P-6 编译产物视觉复核（`main@f3b63e9a`）

12 月 16 日 23:38–23:47，在隔离的临时目录中运行编译后的 CLI，使用本地裸仓库、模拟模型和 Orca 内置浏览器（1280 × 800）复核 Web 卡片。首次运行时模拟模型漏读了用户消息，修正测试脚本后换用新目录重跑。下表记录第二次运行的结果。

| 操作 | 观察结果 | 截图 |
| --- | --- | --- |
| 在 `main` 执行无参 `git push` | 命令只显示一次，下方列出 `remote.git` 路径和 `refs/heads/main`。 | `01-push-main-target-summary.png` |
| 拒绝后切到 `dev`，再次执行无参 `git push` | 同一条命令的目标变为 `refs/heads/dev`。两次均只有 `Allow once` 和 `Reject`，拒绝后远端引用未变。 | `02-push-dev-target-summary.png` |
| 主代理请求写入工作区外的文件 | 主代理卡片提供 `Always allow`。 | `03-main-external-write-always-allow.png` |
| 子代理请求写入工作区外的文件 | 子代理卡片提供同一按钮，提示与主代理一致。 | `04-subagent-external-write-always-allow.png` |

两张写入卡片的 DOM `title` 均为 “Don't ask again for matching requests in this session (including subagents)”。截图只展示卡片归属和按钮，未捕获原生提示。拒绝后外部目录仍为空。浏览器控制台有 1 条 React DevTools 信息，0 条警告、0 条错误。服务和模拟模型均已停止，临时测试目录已清理。

截图保存在仓库外的 Orca 临时目录 `/Users/hansun025/Library/Application Support/orca/chat-scratch/a69c0be9f25c5d272f3eed36a9c04a0c/main-f3b63e9a-p6-visual/`，后续可能被清理。TUI 文案由 `permission-dialog.unit.test.tsx` 覆盖，本次没有手工操作 TUI。

### 按 KISS 原则保留的现状

本次未给 `recorder.ts` 增加设备号和 inode（`dev`、`ino`）校验，也未继续精简 `PreflightResult` 的其余公开字段。`c5a47650` 已迁移 `tool-results-read.ts` 并移除 `askPattern`，这两项已完成。

### 主分支全量回归（`main@78509a97`）

`pnpm typecheck` 和 `pnpm build` 均通过。三组测试合计 **10,849 项通过，13 项跳过，0 项失败**。

| 测试 | 通过 | 跳过 | 失败 |
| --- | ---: | ---: | ---: |
| unit | 6,921 | 0 | 0 |
| contract | 658 | 0 | 0 |
| integration | 3,270 | 13 | 0 |
