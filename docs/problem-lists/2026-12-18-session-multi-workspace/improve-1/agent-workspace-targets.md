# Agent 如何识别工作区和选择工具目标

本地多工作区后端设计。阶段 3 在同一台机器上执行，阶段 6 再接入跨设备选择。[会话规则](00-discussion.md)决定哪些目录已获授权，[serve 实例管理](serve-instance-management.md)决定哪一个实例负责本轮。

## 1. 模型看到什么

在已有的环境提醒中，给已选目录标明 `primary` 和 `additional`。保留 `Current working directory` 的原义，它始终指向本轮解析相对路径的起点。以下示例只展示与工作区有关的行。

```text
Current working directory: /code/ohbaby-agent (primary)
Other selected directories:
- /code/pi (additional)
- /code/kimi-code (additional)
Relative paths use the current working directory.
For another workspace, use an absolute path or set Bash cwd for that call.
```

单工作区只标记主目录，省略空列表和跨目录说明。无工作区时明确说明未绑定工作区，保留当前执行目录和原有会话临时目录提示。目录名可能重复，提供完整路径，不自动列出每个仓库的文件树。项目指令只自动加载主工作区的文件，环境提醒中不添加阅读附加目录指令的提示。

**运行中换主目录时，单独列出两个位置。** 例如本轮从 `ohbaby-agent` 启动，用户把 `pi` 设为主，同时移除了原目录。下次模型请求应看到如下变化。

```text
Current working directory: /code/ohbaby-agent (this turn only)
Primary workspace: /code/pi (default next turn)
Other selected directories:
- /code/kimi-code (additional)
The current working directory is outside the selected workspaces.
```

若原目录仍保留为附加目录，应在列表中显示它并省略最后一句。若原目录仍被另一个已选父目录覆盖，也不能说它在工作区外。已移除的目录不能因旧消息仍有记录而重新获得授权。

### 提醒的更新时机

- [ContextManager](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts) 在 `createRunPromptSnapshot` 中冻结本轮环境。保留本轮实际目录，准备下一次模型请求收集提醒时，再按根会话读取最新的主目录和附加目录。仅在开轮时传入列表会遗漏运行中的变更。
- 扩展[环境提醒](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)，复用[现有快照去重](../../../../packages/ohbaby-agent/src/services/reminder/index.ts)。首次或内容变化时给出完整有效列表，替代旧列表。没有变化不重复注入。上下文压缩或恢复后若有效提示已缺失，重新提供。主代理和子代理都使用这条规则。
- 路径作为数据转义，保持稳定顺序。目录信息变化不额外发起模型请求。模型可能依据旧提示提出调用，工具仍须按执行时的实际授权复核。

## 2. 本机工具如何确定目标

**同一轮只有一个默认起点。** 设本轮从 `/code/ohbaby-agent` 开始，`/code/pi` 是附加目录。两个目录都有 `src/index.ts`。

| 调用 | 实际目标 |
| --- | --- |
| Read 传入 `file_path="src/index.ts"` | `/code/ohbaby-agent/src/index.ts`。若不存在，返回原目标的错误，不到 Pi 重试 |
| Edit 传入 `file_path="/code/pi/src/index.ts"` | 修改 Pi 中的文件。按同一文件系统和实际路径检查版本与冲突 |
| Grep、Glob、List 省略 `path` | 从本轮默认目录开始。要搜 Pi 就传 `path="/code/pi"`，同时查两个仓库就分两次调用 |
| Bash 传入 `cwd="packages/ohbaby-server"` | 在 `/code/ohbaby-agent/packages/ohbaby-server` 启动 |
| Bash 传入 `cwd="/code/pi"`，执行 `cat src/index.ts` | 从 `/code/pi` 启动命令，读取 Pi 的文件 |
| 下一次 Bash 省略 `cwd` | 回到 `/code/ohbaby-agent`。上一条命令中的 `cd` 也不会影响它 |

文件工具沿用 `file_path`，目录与搜索工具沿用 `path`。本地阶段只为 Bash 增加可选的字符串参数 `cwd`。无需让模型为每个本地调用填写工作区编号。

### Bash 的 cwd

1. 省略时使用本轮实际目录。显式传入空白、非字符串、文件或不存在的目录时返回明确错误。保留路径内部的空格，不把参数拼接为 `cd ... && ...`。
2. 调用[目标环境的路径解析](../../../../packages/ohbaby-agent/src/utils/path-canonicalize.ts)。相对路径以本轮目录为基准，绝对路径直接定位，`~` 和 `~/` 使用目标用户的主目录。只解析工具参数，命令字符串中的变量、引号和目录切换交给对应 Shell。
3. 按目标文件系统核实真实目录，固定本次调用的起始位置。指定 `cwd` 不增加工作区授权。在 B 内启动命令也要检查其中可识别的外部脚本和写入目标，继续遵守 Permission 与 Sandbox 规则。
4. 命令分析、审批展示、Auto-review、启动前复核、实际进程和任务记录使用同一目录。等待审批时若路径改指别处，停止原调用，不沿用旧批准执行新目标。并发调用各自持有目录，禁止修改进程全局目录或共享环境。

### 容易遗漏的接入位置

| 位置 | 需要保持的一致性 |
| --- | --- |
| [工具调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts) | 在资源规划前确定本次目标。当前自动审批上下文和复用判断读取 `environment.workdir`，显式指定 B 时不能仍把 A 交给审批。实际目录变化时不得误用原审批 |
| [Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts) 与[命令上下文](../../../../packages/ohbaby-agent/src/sandbox/session-boundary.ts) | 当前 `resolveCommandContext` 固定使用本轮目录。一次解析后，准备、复核和执行共用该次调用的目录。`OHBABY_WORKDIR`、Git 查询、相对文件读写和后台命令日志应与实际启动目录一致 |
| [文件访问](../../../../packages/ohbaby-agent/src/tools/utils/file-access.ts)与[执行前检查](../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts) | 资源锁、审批、读写和 Rewind 使用相同文件身份。两个相对路径同名不代表同一文件，同一文件的路径别名也不能绕开冲突检查 |
| [实例和任务归属](serve-instance-management.md) | 进程的 `cwd` 可以是 B。会话连接、队列和任务管理仍由 A 负责。工具目标不改变主目录 |

## 3. 后续 SSH 如何兼容

阶段 3 只实现本机路径和 Bash 的 `cwd`。跨设备阶段再向模型提供可选的工作区目标标识，字段名留到协议设计时确定。标识对应已选的设备和目录，同一设备的多个工作区可复用连接。工作区标识用于路由，文件身份仍按文件系统标识与实际路径判断。

1. **先选执行环境。** 没有显式目标时沿用本轮默认环境和目录。访问另一台设备必须显式选择该工作区。目标来自当前会话的有效列表，不能从路径、目录名或列表序号猜测设备。
2. **再解析路径。** 有显式目标时，以目标工作区根为本次相对路径起点。绝对路径和 `~` 也在该设备上解释。Bash 的 `cwd` 只调整选定设备内的启动目录。由目标环境提供平台、Shell 和路径规则，宿主不预先展开远端路径。
3. **最后复核并执行。** 资源规划、审批和执行始终指向同一个设备和目录。目标被移除、不可用或连接失败时明确报错，不转到本机或其他工作区重试。审批和结果展示设备及实际路径。

例如本机和树莓派都有 `/srv/app`。显式选中树莓派上的 `/srv/app` 并传 `cwd="tests"`，命令在树莓派的 `/srv/app/tests` 启动。若本轮默认环境为本机，下一次未指定目标的调用仍在本机。用相同路径但不同文件内容验证路由，断开树莓派后确认本机文件不变。

## 4. 三个项目的源码依据

以下路径相对于各自的本地仓库。不同入口的工具参数并不完全相同。

| 项目及版本 | 模型可见的信息和工具行为 | 借鉴点 |
| --- | --- | --- |
| Pi `e5f16d57a` | Coding Agent 的 `packages/coding-agent/src/core/system-prompt.ts` 提供 `<cwd>`。`core/tools/bash.ts` 的模型参数只有 `command` 和 `timeout`。P4 的 `apps/p4/plugins/environments/worker.ts` 按请求提示机器和目录 | 区分模型可传的参数与执行层能力。`packages/env/src/remote-env.ts` 支持命令目录覆盖，`apps/p4/plugins/ssh/host-connections.ts` 按机器复用连接 |
| Kimi Code `bf438aa5bb` | 在 `packages/agent-core-v2/src/` 下，`app/agentProfileCatalog/system.md` 展示当前目录和附加目录，`agent/changeNotifier/changeNotifierService.ts` 说明变更后的有效目录。`agent/tools/os/bash/bash.ts` 对模型公开可选 `cwd` | `environment/environmentWorkspaceView.ts` 从一个起点解析路径，再对多个目录判断归属。ohbaby 沿用自己的工作区外权限规则 |
| Codex `8b7448bd14` | 在 `codex-rs/core/src/` 下，`context/world_state/environment.rs` 表达环境和 `cwd`，`context/environment_context.rs` 可列出工作区根。`tools/handlers/unified_exec.rs` 的 `workdir` 相对选中环境解析 | `environment_selection.rs` 的多环境解析器要求明确目标。ohbaby 按既定规划保留本轮默认目标。Codex 的部分环境展示功能仍在开发中，环境的 `primary` 标识与这里的目录角色含义不同 |
