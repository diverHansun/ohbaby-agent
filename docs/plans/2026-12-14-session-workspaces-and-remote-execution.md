# 会话多工作区与 SSH 远程执行计划

[Improve 09 首版](./2026-12-22-improve-09-remote-workspaces/improve-1/00-discussion.md)先选工作设备，再选这台设备上的目录。默认在本机工作，需要直接读写树莓派的项目时使用 SSH 会话。两种会话的 Agent 都在宿主运行。 发送前可改选设备，第一条消息提交成功后固定设备。换设备新建会话。

## 会话如何使用多个工作区

**多工作区配置跟随会话。** 例如，Mac 上的会话 A 选择 ohbaby-agent 和 Pi 两个仓库，SSH 会话 B 选择树莓派上的源码目录和测试目录。重新打开会话时，各自保留原来的选择。

- 首次多选时，第一个目录默认为主工作区。主工作区决定会话在侧栏的归属、默认工作目录和相对路径的起点。保留无项目聊天。
- [本地工作区授权](../problem-lists/2026-12-18-session-multi-workspace/improve-1/00-discussion.md)以用户选中的目录为准。同一 Git 仓库下可以分别选择多个子目录。识别出仓库根不会扩大授权。
- 主工作区和附加工作区属于同一设备。工具默认使用主工作区，也可以为单次调用指定其他已添加的目录。首版暂缓在同一会话内混用多台设备的工作区。
- 只有用户明确切换主工作区时才移动会话，沿用现有的[会话移动规则](../../packages/ohbaby-agent/src/services/session/working-directory.ts)。增删附加目录、调整顺序或在 Files 面板浏览其他目录，都不改变默认执行位置。
- 添加目录只影响当前会话的工作范围。操作仍遵循会话的审批设置。移除目录后，后续调用不能再沿用该目录带来的授权。

## 普通 SSH 与远程工作区

**命令时长不决定是否使用执行器。** 本机会话用 Bash 运行 `ssh openwrt 'uptime'` 或长时测试，沿用现有任务管理。SSH 会话可以直接用 Grep 搜索树莓派上已授权的工作区。

| 用户要做什么 | 如何执行 | 对远端设备的影响 |
| --- | --- | --- |
| 临时查看设备状态、读日志或运行命令 | 使用现有 Bash，从 Agent 所在机器调用系统 `ssh`。沿用该机器的 SSH 配置、凭据和主机密钥校验 | 无需登记设备或添加工作区。ohbaby 不部署程序，远端只执行用户授权的命令 |
| 在会话里持续浏览、编辑和搜索远端目录，管理命令进程 | 用户在 SSH 模式下选定具体设备，宿主立即准备并读取起始目录 | 按需部署并启动 [`ohbaby-exec`](../ohbaby-exec/goals-duty.md)，无需单独审批安装。只有确认添加的目录才授权给当前会话 |

普通 SSH 命令不会改变主工作区，也不会让 Read、Edit 等工具获得远端目录权限。即使另一会话已在同一设备启动执行器，本机 Bash 中的 `ssh` 仍按原命令执行。OpenWrt 等资源有限的设备可以一直只用这种方式。

### 谁可以管理远程工作区

Improve 09 首版采用方案 A。用户直接在运行 Agent 的机器上管理远程工作区。普通 TUI 在进程内调用工作区与 SSH 模块，按需启动系统 `ssh`，退出时随宿主一起释放连接，无需启动 `ohbaby serve`。使用 `serve` 时，由服务进程持有[连接管理器](../ssh/architecture.md#1-总体架构architecture-overview)，本机 Web 通过服务端调用同一套能力。

查看 SSH 别名与手动连接、增删改手动项、测试登录、确认首次指纹、提交 SSH 账号密码、浏览未授权目录、新增或改绑远程工作区、恢复已主动断开的目标，只向普通进程内 TUI 和通过认证且服务仅监听回环地址的本机 Web 开放。[09-B](./2026-12-22-improve-09-remote-workspaces/improve-1/02-optimization-plan-and-change-scope.md#09-b用户选目录宿主确认授权) 在浏览、首次提交和修改已有会话时核实入口，共用的服务令牌本身不授予管理权。其他客户端可在原会话授权内使用已绑定且未断开的工作区，不能扩大授权。远程主工作区离线时保留会话归属，不自动改用本机。

## 模块划分

Agent 在宿主机器上做决策。本机操作沿用 TypeScript 和 Node.js。只有目标为远程工作区的工具请求才由 TypeScript 客户端通过 SSH 交给 Rust 执行器 `ohbaby-exec`。执行器内嵌 ripgrep 的 Rust 库，远端无需另装 Node.js 或 `rg`。

| 模块 | 职责 |
| --- | --- |
| Session / Workspace | 根会话保存工作设备、主工作区和附加工作区。切换同设备的主目录时保留当前轮的目标与任务归属 |
| [Tool Scheduler](../core/tool-scheduler/goals-duty.md) / Tools | 在资源调度和审批前确定本次调用的设备与目录。Read、Edit、Bash 等工具通过同一套 `ToolExecutionEnvironment` 接口执行 |
| Permission / Sandbox（宿主） | Permission 按会话规则放行、拒绝或发起审核。人工审批和 Auto-review 调用由宿主负责。Sandbox 通过目标环境核实路径和边界，执行器落实操作约束 |
| [SSH 模块](../ssh/goals-duty.md)（宿主，TypeScript） | 复用宿主 SSH 配置，提供目标选择和登录测试，按需预检设备、部署和启动执行器，向 Exec 客户端提供通道并管理连接的复用、释放和重建 |
| [Exec 协议客户端](../ohbaby-exec/client/goals-duty.md)（宿主，TypeScript） | 在已打开的通道上握手，适配工具调用，管理请求、心跳与取消，将结果交还原调用方 |
| `ohbaby-exec`（新增，Rust） | 在目标机器读写文件、搜索、启动和清理进程，响应取消并返回输出。同一程序可按宿主指令完成一次安装维护。无需了解模型、会话或审批规则 |
| ohbaby-server / SDK / Web / TUI | 共用设备和工作区信息，在工具记录与审批中展示执行目标。Web Files 按用户选择浏览文件，浏览操作不改变工具目标 |

### 工具执行环境

**[阶段 1 的实施与验收](../problem-lists/2026-12-15-execution-environment/README.md)只依赖本机。** 先提取接口和本机实现，再接入调度与审批查询。随后可并行迁移文件、搜索和进程三组工具，最后在普通 TUI 和 `ohbaby serve` 上回归。用模拟环境检查工具是否绕过接口。无需 SSH、Rust 执行器或第二台机器。

阶段 1 将 `ToolExecutionEnvironment` 从 `core/tool-scheduler` 提取到 `packages/ohbaby-agent/src/execution/`。调度器和工具共用一个入口，按职责组合三类能力。先提供本机实现，后续接入 SSH 时沿用同一接口。

| 能力 | 作用 | 使用它的工具 |
| --- | --- | --- |
| `fs` | 查询真实路径和文件身份、读写文件及目录。顶层方法继续检查边界 | Read、Write、Edit、List、view_image，另供搜索和 Bash 查询文件信息 |
| `search` | 在目标工作区按内容或路径模式查找文件 | Grep、Glob |
| `process` | 启动命令、接收输出、停止和清理进程 | Bash |

例如，搜索树莓派上的代码时，由树莓派在指定目录里搜索并返回匹配结果。联网搜索 `web_search` 继续使用现有搜索服务。

**执行环境可以复用，每次工具调用单独确定设备和工作目录。** 每轮运行提供默认环境。调度器在资源规划前确定本次调用的目标，审批和执行沿用该目标。单次选择不改变会话的主工作区。阶段 1 先复用本机环境，沿用现有的使用和释放机制。

[阶段 3 的工作区提示和目标选择](../problem-lists/2026-12-18-session-multi-workspace/improve-1/agent-workspace-targets.md)在环境提醒中标明主目录和附加目录。本地文件工具沿用路径参数，Bash 增加单次调用的 `cwd`。06-A 先用受控绑定验证单次调用的 `workspace`，阶段 6 接入真实会话。路径始终由选定环境解析。

阶段 6 分两种情况验收。本机会话可以读 Mac 上的 Pi，修改同一台 Mac 上的 ohbaby-agent，再用本机 Bash 调用 `ssh` 运行树莓派上的测试脚本。SSH 会话可以直接编辑树莓派上的代码，并在同一设备的附加目录中运行测试。下一次调用若未指定工作区，仍回到该会话的主工作区。

**本机文件沿用现有工具。** 普通读写使用 Node.js 的 `fs/promises`。本机 Edit 和 Write 继续共用 [现有的文件处理逻辑](../../packages/ohbaby-agent/src/tools/utils/text-files.ts)，保留版本复查、原子写入和撤销备份。

**Edit 在 Agent 所在机器上完成文本编辑。** 工具通过 `fs` 读取目标文件的内容和版本，在 Agent 侧匹配、替换文本并生成差异预览。确认写入时，目标环境复查文件版本，再原子写回。若发现版本冲突，停止写入并提示重新读取。远程编辑需要传输原文和修改后的内容，换来本机和远程共用一套编辑逻辑。

**远端工作区不另存旧文件。** 宿主不为备份下载原文，执行器也不建备份目录。提交前用远端临时文件暂存新内容，提交结果未知时由宿主保留[核查记录](../ohbaby-exec/client/host-integration.md#4-本机文件历史与远端写入核查)，不自动重发。Rewind 和 Undo 只恢复本机文件。

**Grep 和 Glob 通过 `environment.search` 搜索目标工作区。** 本机继续调用 `@vscode/ripgrep` 提供的 `rg`，远端在执行器内搜索。两端遵循[相同的工具行为](../ohbaby-exec/architecture.md#本机和远端的搜索行为)，工具层继续处理参数、格式化结果和限制输出。List 沿用 `fs` 列出目录。

**[首版允许编辑和撤回消息，保留远端文件改动](../ohbaby-exec/client/host-integration.md#5-编辑和撤回消息时保留远端文件)。** 本机文件沿用现有恢复流程。SSH 会话撤回消息时，已提交的远端文件改动仍保留。

**Bash 和后台任务继续沿用现有实现。** Bash 和 `ShellJobRegistry` 通过 `environment.process` 启动进程，通过 `ProcessHandle` 接收输出、等待退出、请求停止和确认清理。本机实现复用 Node.js 的 `spawn` 和已有的进程树清理逻辑。任务管理、超时策略和日志记录仍由宿主负责。重启恢复仍按本机进程身份处理。

命令从所选工作区所在的机器发起。要使用宿主上的 SSH 配置和凭据，应选择本机工作区。调度器不会因为命令中出现 `ssh` 就切换设备。[远程工作区的命令环境](../ohbaby-exec/architecture.md#远程工作区的命令环境)由目标机器提供，宿主在审批前确定解释器和参数。

### Bash 调用系统 SSH

[本机 Bash](../../packages/ohbaby-agent/src/tools/bash.ts) 可以独立调用系统 SSH。ohbaby 保留原命令、审批和超时机制，不自动追加 SSH 选项，也不维护单独的 SSH 连接池。SSH 会话中执行器启动失败时，宿主返回错误。用户仍可在独立的本机会话中使用普通 SSH。

- **非交互执行。** [本机进程启动后会关闭标准输入](../../packages/ohbaby-agent/src/execution/local-process.ts)。工具说明建议用已配置好非交互登录的目标，写明远端命令并设置超时。遇到常见连接、认证或主机密钥错误时，保留原始输出，提示用户核实配置，不引导用户跳过校验。
- **取消与断线。** 本机进程清理完成，也无法据此确认远端命令已结束。取消、超时或连接中断后先核实任务和远端状态，不自动重试。普通 SSH 命令写入的文件也不享有 Edit 的版本检查和撤销保障。
- **审批展示（规划）。** 对 `ssh openwrt uptime` 这类简单命令，在人工审批摘要中标出目标别名。遇到变量、脚本或复杂转发时，沿用普通 Bash 展示。目标和错误提示不展开 SSH 配置，不参与授权或工具路由。

**方案 B 留待后续评估。** 只有当普通 Bash 无法满足反复选择设备、复用连接等实际需求时，再评估专用 SSH 工具。首版不新增 `SSH Direct` 工具、执行环境或单独的会话模式。

## 远程执行的规划顺序

阶段 4 和 5 共用一份[分批实施指南](./2026-12-21-ohbaby-exec-implementation.md)。开工前先核对下面四件事。阶段 4.1、本机 Bash 改进和阶段 5A 可以并行，首次远端部署另列验收条件。

1. **梳理 SSH 的职责。** 沿用[已确认的模块边界](../ohbaby-exec/goals-duty.md#与-ssh-的职责边界)和[部署时机](../ohbaby-exec/architecture.md#执行器的部署时机)。从选择目标、测试登录、选目录到第一次工具调用，逐步说明宿主、协议客户端和执行器各自做什么。
2. **核对会话与工作区。** 明确设备和登录身份如何标识，谁可以浏览远端目录，用户确认前目录选择器如何限定查询范围，确认后会话如何取得和撤销目录授权。用两台机器上路径相同的目录检查归属、审批和写入核查记录，确保本机文件恢复不会触碰远端。
3. **核对连接与执行。** 统一 TUI 和 `ohbaby serve` 的通道归属、复用、空闲释放和断线处理。对照[执行协议](../ohbaby-exec/dfd-interface.md)，逐项明确何时可以发请求、谁负责取消和清理、哪些结果需要核实。
4. **对照[联合验收 J1–J10](../ssh/test.md)安排测试。** 用本地管道先验请求、文件和进程，SSH 登录单独验身份。实机再验部署、并发修复、传输中断、宿主暂停和资源回收。原型数据用于挑选测试场景，资源门槛与分块参数要用完整实现复测。

## 开发阶段

阶段编号用于对照工作范围和验收目标。先在本机验证多目录授权，再开放跨设备操作。

| 阶段 | 工作内容 | 完成时应能验证 |
| --- | --- | --- |
| 1 | 整理 [ToolExecutionEnvironment](../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts)。一次工作区工具调用中，调度前的资源规划、审批时的文件系统查询，以及最终的文件、搜索和进程操作都使用同一目标环境。审批规则保持不变 | 普通 TUI 和 `ohbaby serve` 共用工具实现。用仅在测试环境中存在的文件验证整条调用链，确保没有绕过环境查询本机。保留现有本地读写、编辑冲突检查和命令取消行为 |
| 2 | 改造 [permission](../permission/goals-duty.md) 和 [sandbox](../sandbox/goals-duty.md)。前者判断是否允许或需要审批，后者负责目标目录、路径边界和执行环境 | 调度前确定目标，审批与执行指向同一设备和目录。授权按会话生效，文件版本和锁能区分不同设备上的同名路径 |
| 3 | 支持一个主工作区和多个本地附加目录，[serve 每轮只用一个主工作区实例](../problem-lists/2026-12-18-session-multi-workspace/improve-1/serve-instance-management.md) | 同一会话能跨仓库读写，另一会话不会继承附加目录。增删或访问附加目录不加载额外后端，也不迁移会话 |
| 4 | 按[五批交付计划](./2026-12-21-ohbaby-exec-implementation.md#执行器的五批交付)开发 Rust 执行器和 TS 客户端，并行改进本机 Bash 的进程清理 | 管道另一端作为独立文件系统接入真实工具。对照本机验证审批、文件版本、断线核查、取消和命令清理 |
| 5A | 接入 SSH 别名选择、手填目标和登录测试，可与阶段 4 并行 | 在未安装执行器的设备上验证[同连接身份核实](../ssh/architecture.md#在同一条连接上核实身份)。不创建执行器目录、不检查版本、不上传文件 |
| 5B | [Improve 08](./2026-12-22-improve-08-ssh-deployment/README.md) 在选定具体 SSH 设备或实际使用已授权目录时按需预检、自动部署，管理连接。Rust 程序同时提供一次性安装维护入口 | 在树莓派与 Linux x64 主机验证安装、内存提醒与拒绝启动、实例复用、同版修复、弱网、宿主暂停、断线和空闲退出。设备离线不影响本机工作 |
| 6 | [Improve 09-A 至 C](./2026-12-22-improve-09-remote-workspaces/improve-1/02-optimization-plan-and-change-scope.md) 接通会话绑定、目录授权、主工作区归属与队列 | 分别验证本机 Bash 调用 SSH 和 SSH 会话内的多目录操作。远端不可用时明确报错，不会改在本机执行 |
| 7 | Improve 09-D 让 Web 和 TUI 支持设备选择、目录选择和目标展示，Web Files 复用现有文件树 | 用户能浏览远程项目、预览文件，并从工具记录和审批提示中识别设备与路径。会话文件仍保存在 Agent 所在机器 |
| 8 | 按实际需求扩展远程交互式终端、后台任务和断线后重新连接 | 分别验证哪些进程可以继续运行、输出如何找回、用户如何停止任务 |

## 并行实施流程

按[撤销文件改动议题的约定](../problem-lists/2026-12-14-rewind-files/improve-1/00-discussion.md)，先完成本机文件撤销实验，确认本机文件的读写和备份方案，再改造同一批工具。期间可以并行调研权限、沙箱和执行器的设计。

图中箭头表示集成和验收的先后关系。绿色表示已有模块改造，蓝色表示新模块开发，橙色表示要共同确认的结果。阶段 4 内部的依赖和试验顺序见[分批流程图](./2026-12-21-ohbaby-exec-implementation.md#并行实施流程)。

```mermaid
flowchart TD
    F["前置 · 确认文件撤销方案"] --> A["1 · 统一工具执行环境"]
    A --> P["2A · 权限与审批"]
    A --> S["2B · 沙箱与路径边界"]
    P --> L["3 · 同一会话使用多个本地目录"]
    S --> L
    A --> D["统一协议样例、宿主接口和验收场景"]
    D --> R["4.1–4.3 · 管道、命令、文件和搜索"]
    D --> B["本机 Bash 收尾改进"]
    R --> I["4.4 · 真实工具与多会话联验"]
    B --> I
    R --> K["08-B · Rust 安装维护与使用锁"]
    K --> G["4.5 / 07 · Linux x64 与 ARM64 产物验证"]
    D --> C["5A · SSH 登录测试（不部署）"]
    C --> N["08-A 至 C · 传输、部署与连接管理"]
    K --> N
    N --> T["5B / 08-D · 真实工具与 SSH 联调"]
    I --> T
    G --> T
    L --> M["6 / 09-A 至 C · 绑定、授权和队列"]
    T --> M
    M --> W["7A / 09-D · Web 设备选择与文件树"]
    M --> U["7B / 09-D · TUI 设备与目录选择"]
    W --> X["8 · 按需扩展终端和后台任务"]
    U --> X

    classDef local fill:#e0f3e8,stroke:#39865c,color:#173e2c
    classDef remote fill:#e0ecff,stroke:#497fc5,color:#19396b
    classDef joint fill:#fff0d6,stroke:#ce8c30,color:#70430e
    class A,P,S,L,B,W,U local
    class R,C,G,K,N remote
    class D,I,T,M joint
```

- **阶段 1 → 2 → 3**　先约定工具如何标识目标、检查文件版本、返回错误和取消命令。随后 permission 和 sandbox 可以分工开发，由一方统一修改调度器及共享类型。两者联合验证通过后再开放多目录。
- **阶段 4、5A → 5B**　先在本地管道上打通 Rust 与 TS，再并行做命令和文件能力。本机 Bash 的收尾改进在 4.4 接入。08-A 至 C 可并行准备，其中 08-B 的 Rust 入口先交给 07 做实际产物验证。08-A 至 C 分项验证、4.4 工具联验、4.5 两个 Linux 目标验证和 5A 登录身份核实通过后，进入 08-D 实机联调。首批发行前再补齐 macOS ARM64、Windows x64 的实机验证。
- **阶段 3、5B → 6**　本机多工作区和 08-D 通过后，先统一根会话绑定，再并行接入目录授权与主工作区归属。阶段 2 让文件标识区分设备，阶段 3 验证本机移除目录后恢复操作会重新检查写权限。阶段 6 验证宿主审核、远端离线时撤回消息和两种会话的文件恢复边界。
- **阶段 6 → 7 → 8**　后端与 SDK 接口确定后，Web 和 TUI 可以并行开发。两端都要分别验证本机会话和 SSH 会话。终端保留和后台任务恢复按实际需求安排，不阻塞基本文件操作与命令执行。

## 文档规范

本计划记录整体顺序。每个议题启动时再按需建立文档，阶段号与 `improve-N` 轮次分开管理。

### 已有模块改造 · plan-code-improvement

建议在 `docs/problem-lists/` 下按议题组织。每个议题用 `README.md` 索引，从 `improve-1/` 开始。同一轮可以分多个阶段实施。

| 建议议题名（创建时加日期前缀） | 覆盖范围 |
| --- | --- |
| [`execution-environment`](../problem-lists/2026-12-15-execution-environment/README.md) | 阶段 1，工具执行环境、工具调度和现有工具改造 |
| `permission-sandbox` | 阶段 2，统一讨论权限和沙箱的职责，分别实施、联合验收 |
| [`session-multi-workspace`](../problem-lists/2026-12-18-session-multi-workspace/README.md) | 阶段 3，会话归属、本地附加目录与授权。[本地多工作区验收记录](../problem-lists/2026-12-18-session-multi-workspace/improve-1/05-implementation-acceptance.md) |
| [`exec-host-integration`](../problem-lists/2026-12-22-exec-host-integration/README.md) | 阶段 4.4（Improve 06），用本地管道把现有工具接到真实执行器。可与[阶段 4.5（Improve 07）的构建与打包准备](./2026-12-22-ohbaby-exec-release.md)并行 |
| [`improve-08-ssh-deployment`](./2026-12-22-improve-08-ssh-deployment/README.md) | 阶段 5B，SSH 自动部署、连接生命周期和多宿主联调。执行器维护复用同一个二进制文件 |
| [Improve 09 · 本机会话与 SSH 会话](./2026-12-22-improve-09-remote-workspaces/README.md) | 阶段 6、7，工作设备、目录授权、服务端与 SDK 接口。[Web 交互](./2026-12-22-improve-09-remote-workspaces/improve-1/frontend-interaction.md) |

每轮按以下顺序编写并确认文档。开发按 02 实施、按 04 自测，完成后独立验收并写入 05。

```text
docs/problem-lists/yyyy-mm-dd-<议题名>/
├── README.md
└── improve-1/
    ├── 00-discussion.md
    ├── 01-problem-analysis-and-current-state.md
    ├── 02-optimization-plan-and-change-scope.md
    ├── 03-reference-projects.md          （可选）
    ├── 04-test-and-acceptance.md
    └── 05-implementation-acceptance.md   （实施完成后）
```

关键改动与原模块设计冲突时，先确认是否需要在模块目录补充改进记录，并与议题双向链接。阶段 8 待需求明确后再划定议题。

### 新模块设计 · plan-module-design

阶段 4 分别描述[远端执行器](../ohbaby-exec/goals-duty.md)和[宿主协议客户端](../ohbaby-exec/client/goals-duty.md)。阶段 5 描述[宿主 SSH 模块](../ssh/goals-duty.md)。可以并行规划，涉及用户使用方式或权限边界的分歧集中讨论。

| 文档 | `ohbaby-exec` | SSH 执行环境 |
| --- | --- | --- |
| `goals-duty.md` | 支持哪些系统操作，哪些业务留给宿主 | 复用本机 SSH 配置和凭据的职责边界 |
| `architecture.md` | 文件、进程和通信如何协作 | [登录、部署、启动和通道管理如何协作](../ssh/architecture.md) |
| `data-model.md` | [请求归属、命令状态、文件版本与写入进度](../ohbaby-exec/data-model.md) | [设备身份、工作区绑定和连接状态](../ssh/data-model.md) |
| `dfd-interface.md` | 请求、输出、错误与取消的通信协议 | [申请连接、交接通道、处理失败和释放资源](../ssh/dfd-interface.md) |
| `use-case.md` | 读取、写入、执行、取消 | [首次添加、并发操作、自动升级、休眠唤醒和断线重连](../ssh/use-case.md) |
| `non-functional.md` | 并发、资源占用和进程清理 | [连接超时、资源上限和异常清理](../ssh/non-functional.md) |
| `test.md` | [客户端与本地管道验收](../ohbaby-exec/client/test.md) | [登录、部署、实机联调和断线验证](../ssh/test.md) |

[执行协议](../ohbaby-exec/dfd-interface.md)统一定义消息格式。[Exec 客户端的宿主接口](../ohbaby-exec/client/dfd-interface.md#通道提供方与客户端)约定如何交接通道。SSH 文档引用该约定，不重复维护协议字段和工具适配逻辑。

## ohbaby-exec 如何工作

普通 TUI 在自己的进程内运行 Agent。使用 `ohbaby serve` 时，由启动服务的机器运行 Agent。两种入口都由 Agent 所在机器管理模型请求、凭据、会话历史和 SSH 连接。远端即使安装了独立的 ohbaby，也不会调用它的 Agent 后端。

1. [展示 SSH 别名或恢复会话](../ssh/goals-duty.md#复用本机-ssh-配置)时不连接设备。测试连接只核实登录主机和账号，不创建独立设备记录。[确认首次指纹](../ssh/goals-duty.md#登录和目标身份)只更新 ohbaby 自己的信任记录。后续预检、上传和启动各自在实际使用的连接上核实身份。
2. 用户在 SSH 模式下选定具体设备后，宿主立即[准备执行器](../ohbaby-exec/architecture.md#执行器的部署时机)，自动读取起始目录，成功后才允许选择目录。仅打开 SSH 选项或查看候选时不连接设备。无需单独审批安装，SSH 主机身份确认和工具审批照常进行。
   - 优先复用可用实例。需要新进程时，宿主先做[设备预检](../ohbaby-exec/architecture.md#部署和启动前的设备检查)。只有安装、修复或升级需要上传程序时才检查安装目录和磁盘余量。
   - 每次启动新进程前检查可用内存。首版采用内存方案 A，资源偏紧但足以启动时只提醒，低于最低门槛时停止。门槛等完整执行器实测后再定。方案 B 的自动低内存模式留待后续评估。
   - 执行器通过标准输入输出交换请求和结果，无需额外监听端口或注册常驻服务。
3. 同一宿主进程复用可用连接，每次调用单独指定工作目录。排队、审批、传输和后台任务均计入占用。目录选择器每次查询结束后释放占用。[最后一次释放后开始计时](../ssh/architecture.md#空闲从最后一次释放开始算)，到期由宿主关闭空闲通道，执行器清理并退出。
4. [正常换版](../ssh/dfd-interface.md#使用权撤销通知)保留原通道上已绑定的调用。宿主实际长暂停后撤销未发操作。上传末块尚未交给写端时取消上传，保留原文件并提示重新发起。合盖、锁屏和关网页本身不触发这条规则。
5. 同一账号下的 Rust 执行器按目标规范路径共用[跨进程提交锁](../ohbaby-exec/architecture.md#多个执行器如何提交文件)。只在最后复查和提交时持锁。不同会话、宿主和新旧连接都遵守这条规则。
6. 失联后，已知结果保留在宿主会话和任务记录里，远端不另存任务结果。活跃任务短断或宿主长暂停后按需[恢复连接](../ssh/architecture.md#断线后按需重建)。确认失联并收尾后不额外等固定秒数。原请求不重发，结果未知时由 Agent 核查和规划。
7. [前台工具失败回到当前轮](../ohbaby-exec/client/host-integration.md#agent-如何继续任务)。后台任务失联、用户停止 Agent、主动断开设备或取消单个远端任务都不额外唤醒 Agent，已停止的工作不自动恢复。后台任务正常完成沿用现有机制。
8. [主动断开设备](../ssh/dfd-interface.md#会话断开与恢复)只影响当前根会话对该目标的使用，其他会话继续。重启后仍需用户明确恢复。

只要 Agent 所在机器停止运行，远端执行器就无法代替它继续推理。需要长期运行时，可以把 `ohbaby serve` 部署在常开机器上。

## 权限和目标选择

本地读写和 Shell 的执行边界沿用 [Permission](../problem-lists/2026-12-16-permission-policy/README.md) 与 [Sandbox](../problem-lists/2026-12-16-sandbox-boundary/README.md) 的结论。跨设备选择见 [09 的入口与授权](./2026-12-22-improve-09-remote-workspaces/improve-1/00-discussion.md#入口与授权)。
