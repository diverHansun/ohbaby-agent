# 02 · ToolExecutionEnvironment 实施方案

**本轮只交付本机实现。** 用户照常使用原来的工具。开发者可以把本机实现换成测试替身，验证从调度到执行的每个工作区操作都使用同一个目标。方案依据 [00 的八项决定](00-discussion.md)，问题编号见 [01](01-problem-analysis-and-current-state.md)。

## 2.1 执行链路

```mermaid
flowchart TD
    R["RunWorker 用现有租约组装默认环境"] --> C["调度器为本次调用确定环境"]
    C --> P["规划资源 · 查询路径 · 现有规则审批"]
    P -->|允许| T["执行工具"]
    P -->|拒绝| D["结束调用"]
    T --> F["fs · 文件和目录"]
    T --> S["search · 工作区搜索"]
    T --> B["process · 启动和控制进程"]
    F --> N["Node.js 和已有文件函数"]
    S --> G["现有 ripgrep 实现"]
    B --> H["现有进程启动和清理逻辑"]
```

调度器从规划开始就能使用环境的查询能力。上图下半部分展示工具实际执行时的分工。审批可以限定本次调用可访问的路径，不能改变设备或工作目录。固定目标后仍要复查真实路径和文件版本，防止等待期间文件被替换。

## 2.2 接口和职责

| 归属 | 提供的能力 | 保留的行为 |
| --- | --- | --- |
| Runtime 和调度器 | 从现有 `SandboxLease` 组装默认环境。每次调用在规划前取用，可复用同一实现 | 租约、作用域、审批、锁和调度顺序由原模块管理。一次性批准的路径仅对本次调用有效 |
| `fs` | 提供真实路径、资源标识和文件身份，读取文件、列目录、按预期版本写入 | 本机复用 Node.js 和现有读写函数。分页、编码、原子替换、新建时防覆盖、写前版本复查均保留 |
| `search` | 按内容或路径模式搜索，逐步交付匹配结果，接受取消和提前停止 | 本机封装现有 ripgrep 实现。Grep、Glob 继续解释参数、限制输出并展示结果 |
| `process` | 根据已检查的命令上下文启动进程，返回 `ProcessHandle` | 句柄提供输出、退出状态、停止和清理确认。平台操作留在本机实现。调度与任务记录保持原状 |

只增加已有调用需要的方法。工作区工具通过统一入口使用能力。本机的文件句柄、子进程对象和具体程序路径留在本机实现内。宿主仍然保存会话、日志、工具输出和撤销备份。

### 旧接口如何保留

将原有 12 个成员（2 个属性和 10 个方法）保留在顶层，必选和可选关系不变。下面的 `ExecutionBoundary` 代表这组成员，迁移时只有一份定义。

| 顶层成员 | 负责什么 |
| --- | --- |
| `workdir`、`scopeKey`、`retain` | 工作目录、作用域、延长本次操作的使用期。Run 仍由原租约释放 |
| `resolvePath`、`resolvePathForExisting`、`resolvePathForWrite` | 分别处理词法路径、已有目标和可新建目标，执行原有边界检查 |
| `containsTrustedPath`、`trustedRoots`、`trustPath` | 查询、列出和登记可信根，沿用现有授权规则 |
| `expectedReadIdentity`、`resolveCommandContext`、`preflight` | 传递只读文件身份、取得命令上下文、执行预检查 |

**顶层判断允许访问哪里，`fs` 提供路径和文件事实。** 工具按原有顶层方法取得经过边界检查的路径，再交给 `fs` 操作。审批前可查询未获批路径的类型和真实位置，不能因此读取内容或创建目录。词法拼接无需访问磁盘。授权包装只调整本次边界，保留原来的三组能力。

### 第 1 步约定的最小接口

下方 TypeScript 草图只约定调用形状，省略数据类型的字段声明。参数和返回值沿用现有工具需要的数据。第 1 步统一确定签名和测试替身，第 2 步验证调用链。三组工具按同一份定义接入。

```ts
interface ToolExecutionEnvironment extends ExecutionBoundary {
  readonly fs: WorkspaceFiles
  readonly search: WorkspaceSearch
  readonly process: WorkspaceProcess
}
interface WorkspaceFiles {
  realpath(path: string): Promise<string>
  targetPath(path: string): Promise<string>
  resourcePath(path: string): Promise<string>
  stat(path: string, options?: { noFollow?: boolean }): Promise<FileInfo>
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>
  readdir(path: string): Promise<DirectoryEntry[]>
  readPage(input: PageRequest): Promise<FilePage>
  readBounded(input: BoundedRead): Promise<Uint8Array>
  readWriteTarget(input: TargetRead): Promise<WriteTarget>
  writeAtomic(input: AtomicWrite): Promise<WriteResult>
}
interface WorkspaceSearch {
  grep(input: GrepRequest): Promise<SearchCompletion>
  glob(input: GlobRequest): Promise<GlobProcessCompletion>
}
interface WorkspaceProcess {
  spawn(input: PreparedCommand): ProcessHandle
}
interface ProcessHandle {
  readonly local?: LocalProcessIdentity
  observe(events: ProcessEvents): void
  closeOutput(): void
  stop(): Promise<StopResult>
  probeTree(): ProcessTreeState
}
```

- **路径**。`realpath` 要求目标存在。`targetPath` 按现有逻辑解析已存在的父目录并接回缺失部分。`resourcePath` 返回锁和并发判断用的标识，不能拿它打开文件。`stat` 支持不跟随末级链接，返回文件类型、身份和现有版本信息。查不到和无权读取保持不同错误。
- **文件**。请求携带目标路径和已有的取消信号。分页保留 offset、limit、cursor、预期身份，返回内容、续读信息和观察版本。限量读取保留字节上限、预期版本及防跟随选项。写前检查保留预览预算、BOM 和版本。原子写入携带内容和已有版本或新建意图，返回新版本、大小及原有元数据提示。Edit 的匹配、替换和差异留在工具层。
- **搜索**。沿用现有搜索参数、信号和回调。Grep 使用 `onMatch/onFileEnd`，Glob 使用 `onPath`，保留各自的停止原因和清理通知。程序路径由本机实现提供。
- **进程**。输入沿用预检查确认的程序、参数、目录和环境变量。启动时接好输出和错误处理，注册监听前不得丢失事件。本机实现接管标准输入关闭、Windows 进程管理和输出流销毁。`observe` 分别报告标准输出、错误输出、启动或流错误、退出码与信号、流关闭。`closeOutput` 供收尾超时使用。`stop` 返回原有清理结果，`probeTree` 可继续确认，不能把退出或关闭输出当成整棵进程树已停止。`probeTree` 只返回最近一次已知的状态，不能阻塞等待查询。将来远端实现通过 `observe` 上报状态变化，无需修改签名。

## 2.3 四步实施

下图全部属于总规划的阶段 1。在第 2 步确定共用接口、调用上下文和测试入口后，三组工具可以分开改。

```mermaid
flowchart TD
    A["1 · 接口和本机实现"] --> B["2 · 调度和审批查询"]
    B --> F["3A · 文件与图片"]
    B --> S["3B · 搜索"]
    B --> P["3C · Bash 和进程"]
    F --> V["4 · 联合回归"]
    S --> V
    P --> V
    classDef parallel fill:#def3e4,stroke:#45965f,color:#173e2c
    class F,S,P parallel
```

| 步骤 | 工作与交接条件 | [验收用例](04-test-and-acceptance.md) |
| --- | --- | --- |
| 1 · P1 | 确定上方接口与测试替身，把本机能力接到现有运行入口。主代理和子代理保留各自目录及租约。能在测试中传入替代环境 | T1 |
| 2 · P1、P2 | 同一目标贯穿批量规划、实际资源解析、审批所需的查询和获批后的环境包装。保留工作区外单次授权、Shell 预检查与工具结果只读规则。在模拟环境中先验证到工具入口 | T2、T3 |
| 3A · P3 | 迁移 Read、Write、Edit、List、view_image、创建父目录和备份时对原文件的补读。Agent 保留编辑、差异预览和历史记录，目标环境完成读写 | T4、T5 |
| 3B · P4 | Grep、Glob 通过环境查文件类型并调用搜索，停止时仍报告进程清理情况 | T6 |
| 3C · P5 | Bash 负责命令前后的文件版本观察和发起命令，任务管理器通过进程句柄接管。沿用前后台转换、超时、日志和释放流程 | T7、T8 |
| 4 · P1–P5 | 把第 2 步的测试接到真实内建工具，完成两种入口的本机回归 | T9、T10 |

## 2.4 改动面与并行分工

改造集中在 `packages/ohbaby-agent/src/`。前两步统一维护 `execution/`、Runtime 组装和调度器的共享类型。交接时明确路径查询、取消、错误返回和清理责任。三个并行分支各自负责一组工具、本机实现和对应测试，共享接口需要调整时先协调再合并。

文件分支要一起验证文件历史的原文补读和恢复。搜索分支保留 ripgrep 自己的停止与清理逻辑，可以独立于 Bash 迁移。进程分支保留现有任务管理器。具体源码位置见 [01 的现状分析](01-problem-analysis-and-current-state.md)。

### 步骤 2 · 规划、审批和加锁共用同一套路径查询

1. 在组装环境时共用一份文件查询能力。租约的真实路径查询、可信根登记、Shell 和 Sandbox 的预检查只接入所需的查询函数。本机复用已有实现，替身同时替换这些查询。不要只替换工具的 `fs` 而保留另一套本机查询。此次只改接线，租约和沙箱的结构调整留给总规划阶段 2B。租约早于环境创建，因此要先准备本机文件查询，再在 `sandboxManager.acquire` 时传入，最后用同一份查询组装环境的 `fs`。
2. 覆盖批量规划、实际解析、读写审批路径、工作区外授权范围、Grep 单文件判断、获批后复查和记住授权。评估规则、批准一次与记住授权的区别不变。宿主工具结果目录继续独立校验，不能把这项例外扩到工作区。
3. 锁仍按本机路径区分，`withFileLock` 的覆盖、等待和释放规则不变。把同一 `resourcePath` 查询传给资源申请和复查，直接调用工具及复用租约时也要传递。保留锁内复查，不能将先前的规划结果当作永久有效。无工具环境的本机恢复继续使用本机路径规则。

### 步骤 3A · 目标文件与宿主文件分开

- `view_image` 从目标环境限量读取原图，保留文件身份校验。转码和会话快照放在宿主。Write 创建缺失的父目录和检查末级链接均走本次 `fs`，预览不建目录。
- 写入时优先使用已取得的原文。需要补读时，将本次环境的限量读取函数传给备份准备逻辑，按原版本和原上限读取，保留不跟随链接的要求。备份内容和历史记录仍写到宿主。
- **用户点击撤销时直接复用本机恢复实现。** 恢复不依赖活动 Run，无需伪造租约。继续检查访问权、父目录、内容哈希和版本，按原规则加锁、写回或删除。本轮不改历史表，也不对模拟目标发起界面撤销。历史记录如何标识设备，留到总规划阶段 6 讨论。

### 步骤 3C · 运行中的进程和重启恢复分开

- 3C 负责 `observeShellFile`。符合已有简单读取条件的前台命令（如 `cat x`）在执行前后都从同一 `fs` 取得版本。保留成功、输出完整且未截断等条件，路径和版本一致时才记录。查询失败不拦截命令，不猜测已读取的版本。
- `ShellJobRegistry` 继续先预留任务、复查取消，再调用启动工厂。保留后台接管、输出收尾与清理确认的先后关系。先接入本机句柄，再移除任务管理器直接操作 `ChildProcess` 的代码。已有进程树探测、停止、输出排空和超时逻辑不重写。
- `ProcessHandle` 只覆盖进程运行期间。可选的 `local` 为现有本机任务记录提供 pid、pgid 和获取启动身份的途径。真实本机任务仍按原规则采集和持久化，不能因接口可选就省略。测试句柄可以没有本机身份，不能仅凭缺少 pid 推断清理成功。
- 本机 Agent 服务重启后仍由 `shell-jobs/recovery.ts` 按存量记录复核进程身份。保持已有恢复能力和数据库格式。跨设备重连与恢复留在总规划阶段 8。

## 2.5 兼容与迁移

- 现有工具参数、输出、错误提示、审批方式、会话和任务存储格式保持兼容。无需改动 Web、SDK 或数据库协议。
- 迁移时可从原入口转出同一个环境类型。仅在明确的独立本机入口且没有传入环境、工作目录或既有命令上下文时，由本机环境构造函数取一次 `process.cwd()`。Bash 自身不推断目录。正常运行时缺少有效环境应明确报错，已选目标失败也不能切回本机重试。
- 文件版本、锁和备份针对同一个目标。保持 Edit 与 Write 原有的读取要求，保留预览模式。写入已提交但元数据读取失败时沿用现有提示，避免重复写入。
- Run 结束时释放自己的引用。仍在执行或清理的操作沿用 `retain/release`，后台任务接管后由现有任务管理器释放。停止请求发出后等待原有清理确认。

## 2.6 风险与回退

最容易遗漏的是审批临时包装丢失环境能力、备份补读绕过目标和后台任务提前释放。分别用 T3、T5、T8 验证。每一步保持可独立验证，某组迁移失败时先回退该组的接线与实现，保留其他已通过的组。若问题在共享接口，先撤回依赖改动，再回退接口。不同时运行两条写入或命令路径。

## 2.7 范围核对

决定 01–03 由步骤 1、2 落实，04–07 分别在步骤 3A、3B、3C 落实，08 由步骤 4 验证。现有工具按原有方式调用，用户无需做额外配置。

## 2.8 留在其他议题

权限和沙箱策略调整、多工作区选择、跨设备身份、SSH、Rust、远程终端均留在[总规划](../../../plans/2026-12-14-session-workspaces-and-remote-execution.md)中。此处不定义远程接口、部署方式或设备配置。
