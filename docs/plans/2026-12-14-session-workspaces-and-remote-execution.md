# 会话多工作区与 SSH 远程执行计划

目标是在同一段对话里，让 Agent 参考本机的 Pi 源码、修改本机的 ohbaby-agent，再到树莓派的测试目录运行验证。用户可以随时查看各个目录里的文件，也能看清每次操作会落在哪台设备上。

## 会话如何使用多个工作区

**多工作区配置跟随会话。一个会话最多归属一个主项目，可以额外选择多个工作区。** 例如，ohbaby-agent 项目下的会话 A 添加了 Pi 和树莓派上的测试目录。会话 B 仍按自己的配置工作，项目设置不变。重新打开 A 时，保留它选择的目录。

- 首次多选时，第一个目录默认为主工作区。主工作区决定会话在侧栏的归属、默认工作目录和相对路径的起点。保留无项目聊天。
- [本地工作区授权](../problem-lists/2026-12-18-session-multi-workspace/improve-1/00-discussion.md)以用户选中的目录为准。同一 Git 仓库下可以分别选择多个子目录。识别出仓库根不会扩大授权。
- 主工作区和附加工作区都可以在本机或远端。同一台机器可以添加多个目录。工具默认使用主工作区，也可以为单次调用指定其他已添加的目录。
- 只有用户明确切换主工作区时才移动会话，沿用现有的[会话移动规则](../../packages/ohbaby-agent/src/services/session/working-directory.ts)。增删附加目录、调整顺序或在 Files 面板浏览其他目录，都不改变默认执行位置。
- 添加目录只影响当前会话的工作范围。操作仍遵循会话的审批设置。移除目录后，后续调用不能再沿用该目录带来的授权。

## 模块划分

Agent 在宿主机器上做决策。调度器确定目标工作区后，本机操作直接使用 Node.js，远程操作由 TypeScript 客户端通过 SSH 交给自研的 Rust 执行器 `ohbaby-runner`。

| 模块 | 职责 |
| --- | --- |
| Session / Workspace | 保存会话的主工作区和附加工作区，记录每个目录所在的设备。切换主工作区时处理会话归属和待执行任务 |
| [Tool Scheduler](../core/tool-scheduler/goals-duty.md) / Tools | 在资源调度和审批前确定本次调用的设备与目录。Read、Edit、Bash 等工具通过同一套 `ToolExecutionEnvironment` 接口执行 |
| permission / sandbox | permission 根据会话规则决定放行、拒绝或询问用户。sandbox 在目标环境解析路径、检查目录边界并管理环境的使用期限 |
| SSH 执行环境（新增，TypeScript） | 管理设备配置和 SSH 连接，部署、启动执行器，将工具请求发往远端，把结果、错误和进程状态交回调度器 |
| `ohbaby-runner`（新增，Rust） | 在目标机器读写文件、搜索、启动和清理进程，响应取消并返回输出。无需了解模型、会话或审批规则 |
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

[阶段 3 的工作区提示和目标选择](../problem-lists/2026-12-18-session-multi-workspace/improve-1/agent-workspace-targets.md)在环境提醒中标明主目录和附加目录。本地文件工具沿用路径参数，Bash 增加单次调用的 `cwd`。阶段 6 再增加显式跨设备选择，路径始终由选定环境解析。

以下跨设备示例留到阶段 6 验证。Read 可以读 Mac 上的 Pi，Edit 可以改同一台 Mac 上的 ohbaby-agent。两次调用共用本机执行能力，各自使用对应仓库的目录。接着 Bash 可以在树莓派的测试目录运行命令。下一次调用若未指定工作区，仍回到主工作区。

**文件操作沿用 Pi Coding Agent 的做法，按工具实际需要封装。** 本机的普通操作直接调用 Node.js 的 `fs/promises`，只暴露工具用到的能力。涉及文件版本检查、原子写入和撤销备份时，复用 ohbaby [现有的文件处理逻辑](../../packages/ohbaby-agent/src/tools/utils/text-files.ts)。例如，Edit 和 Write 继续共用 `writeTextFileAtomic`，保留写入前的版本复查和原文件权限处理。

**Edit 在 Agent 所在机器上完成文本编辑。** 工具通过 `fs` 读取目标文件的内容和版本，在 Agent 侧匹配、替换文本并生成差异预览。确认写入时，目标环境复查文件版本，再原子写回。若发现版本冲突，停止写入并提示重新读取。远程编辑需要传输原文和修改后的内容，换来本机和远程共用一套编辑逻辑。

**本机搜索复用现有的 ripgrep 实现。** Grep 和 Glob 通过 `environment.search` 搜索目标工作区，保留现有的取消和提前停止能力。工具层继续处理参数、格式化结果和限制输出。List 沿用 `fs` 列出目录。

**Bash 和后台任务继续沿用现有实现。** Bash 和 `ShellJobRegistry` 通过 `environment.process` 启动进程，通过 `ProcessHandle` 接收输出、等待退出、请求停止和确认清理。本机实现复用 Node.js 的 `spawn` 和已有的进程树清理逻辑。任务管理、超时策略和日志记录仍由宿主负责。重启恢复仍按本机进程身份处理。用户从界面撤销文件修改时，沿用本机恢复流程，无需活动租约。

## 开发阶段

阶段编号用于对照工作范围和验收目标。先在本机验证多目录授权，再开放跨设备操作。远程执行器可以在本地多目录开发期间独立验证。

| 阶段 | 工作内容 | 完成时应能验证 |
| --- | --- | --- |
| 1 | 整理 [ToolExecutionEnvironment](../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts)。一次工作区工具调用中，调度前的资源规划、审批时的文件系统查询，以及最终的文件、搜索和进程操作都使用同一目标环境。审批规则保持不变 | 普通 TUI 和 `ohbaby serve` 共用工具实现。用仅在测试环境中存在的文件验证整条调用链，确保没有绕过环境查询本机。保留现有本地读写、编辑冲突检查和命令取消行为 |
| 2 | 改造 [permission](../permission/goals-duty.md) 和 [sandbox](../sandbox/goals-duty.md)。前者判断是否允许或需要审批，后者负责目标目录、路径边界和执行环境 | 调度前确定目标，审批与执行指向同一设备和目录。授权按会话生效，文件版本和锁能区分不同设备上的同名路径 |
| 3 | 支持一个主工作区和多个本地附加目录，[serve 每轮只用一个主工作区实例](../problem-lists/2026-12-18-session-multi-workspace/improve-1/serve-instance-management.md) | 同一会话能跨仓库读写，另一会话不会继承附加目录。增删或访问附加目录不加载额外后端，也不迁移会话 |
| 4 | 开发 `ohbaby-runner`，按 ohbaby 工具需求实现文件操作、搜索、命令执行和进程管理 | 通过本地管道对照验证 Node.js 实现与 Rust 执行器的行为，包括流式输出、取消和错误返回 |
| 5 | 接入系统 SSH，按需部署、启动和复用执行器 | 在树莓派验证首次连接、再次使用、空闲退出和断线恢复。设备离线不影响本机工作 |
| 6 | 允许同一会话组合本机和远程工作区 | 完成开篇的跨设备任务。远端不可用时明确报错，不会改在本机执行 |
| 7 | Web 和 TUI 支持设备管理、目录选择和目标展示，Web Files 复用现有文件树 | 用户能浏览远程项目、预览文件，并从工具记录和审批提示中识别设备与路径。会话文件仍保存在 Agent 所在机器 |
| 8 | 按实际需求扩展远程交互式终端、后台任务和断线后重新连接 | 分别验证哪些进程可以继续运行、输出如何找回、用户如何停止任务 |

## 并行实施流程

按[撤销文件改动议题的约定](../problem-lists/2026-12-14-rewind-files/improve-1/00-discussion.md)，先完成文件撤销实验，确认采用的文件读写和备份方案，再改造同一批工具。期间可以并行调研权限、沙箱和执行器的设计。

图中箭头表示集成和验收的先后关系。绿色表示已有模块改造，蓝色表示新模块开发。阶段 2 和 7 各自拆成两项并行工作，两条开发线在橙色的阶段 6 汇合。

```mermaid
flowchart TD
    F["前置 · 确认文件撤销方案"] --> A["1 · 统一工具执行环境"]
    A --> P["2A · 权限与审批"]
    A --> S["2B · 沙箱与路径边界"]
    P --> L["3 · 同一会话使用多个本地目录"]
    S --> L
    A --> R["4 · ohbaby-runner 本地管道验证"]
    R --> T["5 · SSH 部署与实机联调"]
    L --> M["6 · 跨设备多工作区验收"]
    T --> M
    M --> W["7A · Web 设备管理与文件树"]
    M --> U["7B · TUI 设备与目录选择"]
    W --> X["8 · 按需扩展终端和后台任务"]
    U --> X

    classDef local fill:#e0f3e8,stroke:#39865c,color:#173e2c
    classDef remote fill:#e0ecff,stroke:#497fc5,color:#19396b
    classDef joint fill:#fff0d6,stroke:#ce8c30,color:#70430e
    class A,P,S,L,W,U local
    class R,T remote
    class M joint
```

- **阶段 1 → 2、4**　先约定工具如何标识目标、检查文件版本、返回错误和取消命令。随后 permission 和 sandbox 可以分工开发，由一方统一修改调度器及共享类型。两者联合验证通过后再开放多目录。同期可开发 Rust 执行器。
- **阶段 4 → 5**　通信协议确定后，Rust 端用本地管道测试，TypeScript 端用模拟执行器测试。真实部署、断线和进程清理要等两端接通后，在树莓派和 Linux x86_64 主机上验证。
- **阶段 3、5 → 6**　两条线各自验收后再做跨设备测试。文件撤销分三步验证。阶段 2 让文件标识区分设备，阶段 3 验证移除目录后恢复操作会重新检查写权限，阶段 6 明确远端掉线导致部分文件恢复失败时如何处理。
- **阶段 6 → 7 → 8**　后端与 SDK 接口确定后，Web 和 TUI 可以并行开发。两端都要用真实的跨设备会话验收。终端保留和后台任务恢复按实际需求安排，不阻塞基本文件操作与命令执行。

## 文档规范

本计划记录整体顺序。每个议题启动时再按需建立文档，阶段号与 `improve-N` 轮次分开管理。

### 已有模块改造 · plan-code-improvement

建议在 `docs/problem-lists/` 下按议题组织。每个议题用 `README.md` 索引，从 `improve-1/` 开始。同一轮可以分多个阶段实施。

| 建议议题名（创建时加日期前缀） | 覆盖范围 |
| --- | --- |
| [`execution-environment`](../problem-lists/2026-12-15-execution-environment/README.md) | 阶段 1，工具执行环境、工具调度和现有工具改造 |
| `permission-sandbox` | 阶段 2，统一讨论权限和沙箱的职责，分别实施、联合验收 |
| [`session-multi-workspace`](../problem-lists/2026-12-18-session-multi-workspace/README.md) | 阶段 3，会话归属、本地附加目录与授权。[本地多工作区验收记录](../problem-lists/2026-12-18-session-multi-workspace/improve-1/05-implementation-acceptance.md) |
| `remote-workspace-integration` | 阶段 6、7，跨设备执行、服务端与 SDK 接口、Web 和 TUI 接入 |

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

阶段 4 的 `docs/ohbaby-runner/` 和阶段 5 的 `docs/ssh/` 分别描述远端执行器和宿主端 SSH 执行环境。两个模块可以同步讨论，各自按以下顺序逐项确认。

| 文档 | `ohbaby-runner` | SSH 执行环境 |
| --- | --- | --- |
| `goals-duty.md` | 支持哪些系统操作，哪些业务留给宿主 | 设备管理和远程执行的职责边界 |
| `architecture.md` | 文件、进程和通信如何协作 | SSH 客户端如何接入工具执行环境 |
| `data-model.md` | 请求、文件句柄和进程状态 | 设备、连接和工作目录 |
| `dfd-interface.md` | 请求、输出、错误与取消的通信协议 | 如何将工具调用转换为协议请求并处理结果 |
| `use-case.md` | 读取、写入、执行、取消 | 首次连接、复用、重连和版本更换 |
| `non-functional.md` | 并发、资源占用和进程清理 | 连接延迟、超时和异常退出 |
| `test.md` | 本地对照测试和协议测试 | 模拟执行器测试、实机联调和断线验证 |

通信协议统一维护在 `docs/ohbaby-runner/dfd-interface.md`。SSH 文档引用该定义，只补充客户端如何使用协议，避免两端分别维护字段表。

## ohbaby-runner 如何工作

普通 TUI 在自己的进程内运行 Agent。使用 `ohbaby serve` 时，由启动服务的机器运行 Agent。两种入口都由 Agent 所在机器管理模型请求、凭据、会话历史和 SSH 连接。远端即使安装了独立的 ohbaby，也不会调用它的 Agent 后端。

1. 启动 ohbaby 时只读取设备配置。用户测试连接、浏览远程目录或工具首次访问远端时，才建立 SSH 连接。
2. 检测平台并校验 `ohbaby-runner`，缺少匹配版本时上传。通过 SSH 启动它，用标准输入输出交换请求和结果，无需额外监听端口或注册常驻服务。
3. 同一宿主进程复用可用连接，每次调用单独指定工作目录。没有活跃任务、终端或传输后，空闲一段时间再退出。
4. 断线后保留本机会话。无法确认是否完成的写入或命令标记为结果未知，重连时不自动重发。

只要 Agent 所在机器停止运行，远端执行器就无法代替它继续推理。需要长期运行时，可以把 `ohbaby serve` 部署在常开机器上。

## 后续再定

本地读写和 Shell 的执行边界沿用 [Permission](../problem-lists/2026-12-16-permission-policy/README.md) 与 [Sandbox](../problem-lists/2026-12-16-sandbox-boundary/README.md) 的结论。进入远程阶段时再确定跨设备目标选择、执行器的通信协议和空闲时长。
