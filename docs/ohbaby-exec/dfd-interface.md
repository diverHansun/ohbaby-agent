# ohbaby-exec 数据流与执行协议

## 1. 上下文与范围（Context & Scope）

本文定义宿主 TypeScript 协议客户端与 Rust 执行器共同遵守的 v1 协议，承接[目标与职责](./goals-duty.md#与-ssh-的职责边界)、[架构](./architecture.md#基于标准输入输出的执行协议)和[数据模型](./data-model.md)。两端可以在同一台机器上通过管道完成全部协议测试。

起点是一个已进入执行模式的程序。宿主写入它的标准输入，读取标准输出。执行器自己的标准错误只用于诊断。**用户命令的标准错误属于命令输出**，与标准输出一样按请求编号传回。通道失效时，双方各自收尾。

设备认证、传输和连接生命周期见 [SSH 接口](../ssh/dfd-interface.md)。[安装维护](./architecture.md#并发安装与校验)由宿主单独启动同一程序，使用独立的进程输入输出与退出状态，不发送 `hello`，不增加 v1 消息或操作。试启动和正式启动仍使用下述握手。这里的文件写入只涉及工作区内容。

## 2. 数据流描述（Data Flow Description）

1. **识别执行环境。** 宿主发出握手请求。执行器核对协议，探测本次可用的文件、搜索、命令和进程清理能力。宿主检查回执，通过后才允许业务请求进入通道。
2. **发起调用。** 宿主按会话确定本次操作的设备、工作目录和允许范围。路径核实等前置查询也使用目标执行环境。宿主完成相应授权检查，为每次操作登记请求编号，然后发送。执行器校验并登记请求，再排队或开始执行。
3. **处理数据。** 读取、列目录和搜索由执行器在目标机器上完成，分批返回结果。写入时宿主提供内容，执行器暂存、复查并提交。命令由执行器启动，输出、退出和清理状态交给宿主现有的任务管理器。
4. **结束请求。** 执行器以一条最终结果或错误结束请求。宿主按本次连接和编号交给原调用方。多个请求可以交错，单个请求结束不影响其他请求。
5. **取消或失联。** 用户停止任务或命令到达执行期限时，宿主只取消对应请求。应用层心跳独立于任务输出。通道失效时，执行器停止接收新任务并限时清理，宿主保留已知结果，单独核实可能已执行的写入和命令。

例如，会话 A 的命令持续输出，会话 B 同时写文件。B 写盘慢时，宿主暂停发送 B 的数据块，仍可取消 A。A 的退出码只归 A，B 必须等到自己的提交回执才能报告写入成功。

## 3. 接口定义（Interface Definition）

### 3.1 帧和消息

每帧以 **4 字节无符号大端整数**开头，值为随后一条 UTF-8 JSON 对象的字节数，不含前缀。收满前缀并核对长度后再为正文分配空间。一次读取可以只得到部分帧，也可以得到多帧。标准输出从第一个字节起只含帧，不搜索同步标记。

- v1 首轮联调两端统一使用 **1 MiB** 的 JSON 正文上限，握手也适用。它限制单帧，工具处理的文件大小仍按[现有预算](../../packages/ohbaby-agent/src/tools/utils/mutation-budgets.ts#L3)判断。发布前按实测复核这个共同上限。
- 普通文本用 JSON 字符串。文件字节和命令输出使用带填充的标准 Base64，每块独立编码。计算帧大小时要计入 JSON 和 Base64 开销。文件长度、偏移、写入进度一律按**解码后的字节数**计算。
- **发送时另设较小的分块预算。** 首轮让普通数据帧编码后不超过 **64 KiB**，计入长度前缀、JSON 和 Base64。两端都按这个预算切分文件、命令输出、目录和搜索批次。小文件内联也受限，超过就分块。按编码后的大小计算，不把 64 KiB 当原始块长或握手的写入窗口。接收端仍按 1 MiB 正文上限解码，不能仅因对端超过分块试值就断开共享通道。
- 不可拆分的业务请求也遵守发送预算，避免大帧长时间挡住控制消息。命令参数、环境变更或路径使整帧超过发送预算时，客户端在发送前只对本次请求报告 `LIMIT_EXCEEDED`，撤回请求登记，不截断参数或改写命令。记录受影响的真实用例，发布前复核发送预算。
- `id` 使用正的 JavaScript 安全整数。握手用 1，后续请求按发出顺序严格递增，允许跳号，通道内不复用。事件、取消和最终消息引用原编号。心跳不占用请求编号。TypeScript 的回调、句柄、`AbortSignal` 和 Rust 的进程对象都留在各自一端。

协议共六类消息，其中 `event` 按方向列出两种用途。

| `type` | 方向 | 其余字段 | 用途 |
| --- | --- | --- | --- |
| `request` | 宿主 → 执行器 | `id, op, params` | 发起操作。`params` 是对象 |
| `event` | 执行器 → 宿主 | `id, kind, data` | 输出、文件数据、搜索结果或状态。`data` 是对象 |
| `event` | 宿主 → 执行器 | `id, kind, data` | 仅用于活跃写入请求的 `writeChunk` |
| `result` | 执行器 → 宿主 | `id, value` | 最终结果。`value` 是对象，无返回值时为 `{}` |
| `error` | 执行器 → 宿主 | `id, code, message`，可附 `path, syscall` | 请求最终失败 |
| `cancel` | 宿主 → 执行器 | `id` | 停止指定请求，无独立回执 |
| `ping` | 双向 | 无 | 表示本端仍有响应，不回送 |

两端各自串行写完整帧，限制总排队字节数，在帧之间给心跳、取消和进度反馈保留发送机会。同一请求的数据按顺序传递，最终消息不能越过本请求最后一条事件。接收端不因等待慢盘或子进程而停止读帧。普通业务队列已满时仍要处理活跃请求的控制消息。

### 3.2 一次握手

宿主首帧固定为 `hello`。执行器只接受一次，检查协议后返回本次运行的环境信息。以下示例省略长度前缀。示例中的发行版本、窗口和心跳间隔用于说明字段。

```json
{"type":"request","id":1,"op":"hello","params":{"protocol":1}}
```

```json
{
  "type": "result",
  "id": 1,
  "value": {
    "protocol": 1,
    "executorVersion": "0.3.0",
    "platform": "linux",
    "arch": "arm64",
    "home": "/home/pi",
    "caseSensitive": true,
    "shellPath": "/bin/bash",
    "cleanupMode": "linuxSupervisor",
    "capabilities": ["fs.path", "fs.stat", "fs.mkdir", "fs.readdir", "fs.read", "fs.writeAtomic", "search.grep", "search.glob", "exec"],
    "writeWindowBytes": 262144,
    "heartbeatMs": 5000
  }
}
```

- **兼容性。** 双方都检查 `protocol` 等于整数 `1`。改变已有字段含义或移除必需字段要更换协议版本。`executorVersion` 是实际程序发行版本，宿主核对它与本次预期启动的版本是否相同。宿主与执行器可以各自发版。版本、目标系统或架构不符时，宿主拒绝本次握手。
- **目标环境。** `platform` 取 `linux / darwin / win32`，`arch` 取 `x64 / arm64`。宿主由平台确定路径语法，与绝对路径 `home`、`caseSensitive` 一起构造 [TargetPaths](../../packages/ohbaby-agent/src/utils/path-canonicalize.ts#L5)。`shellPath` 为目标默认解释器的绝对路径或 `null`。清理方式 `cleanupMode` 取 `linuxSupervisor / processGroup / windowsJob / none`，按[本次实际能力](./architecture.md#平台兼容与验证)报告。
- **可用操作。** `capabilities` 直接列出支持的业务操作名。未列出的操作不可调用。没有受支持的 Shell 或无法管理进程时，不列出 `exec`，文件操作仍可用。宿主忽略未知的附加响应字段和能力名，不能依赖未声明的功能。执行器必须拒绝无法落实的请求约束，不能默默放宽。试启动和正式握手都校验回执结构、协议、版本、平台与架构，不要求全部操作可用。宿主发起具体操作前再检查所需能力，例如选择目录需要 `fs.path`、`fs.stat` 和 `fs.readdir`。缺项只报本次 `UNSUPPORTED`，不保存未经核实的目录。
- **两个运行参数。** `heartbeatMs` 是正整数。支持 `fs.writeAtomic` 时还必须给出正整数 `writeWindowBytes`，表示单个分块写入允许的最大未确认字节数。两个数都必须能以 JavaScript 安全整数表示，`3T` 必须能作为宿主有效的定时器延迟，否则拒绝握手。握手期间不发心跳。宿主校验回执后即可发请求，无需再发确认消息。

提供方把[剩余握手时间](../ssh/non-functional.md#连接和操作分别计时)交给客户端，客户端负责这一轮 `hello` 的超时。执行器自行限制等待首帧的时间，半帧不能续期。协议版本不支持时，执行器先返回同号 `error`，错误码为 `PROTOCOL_MISMATCH`，附 `protocol` 表示自身支持的版本，然后结束通道。握手失败、超时或回执不合法时，双方结束本次通道。握手不传递设备凭据、会话历史或整份进程环境。

### 3.3 文件与搜索

宿主按 [`ToolExecutionEnvironment`](../../packages/ohbaby-agent/src/execution/types.ts#L69) 把工具调用转换为下列操作。除握手外，每个请求的 `params` 都带本次授权的 `root`，路径按目标系统写成绝对路径。`fs.targetPaths` 在每项里分别携带。宿主逐次检查操作权限。执行器检查文件目标、链接解析结果和命令工作目录，拒绝越界。路径查询只返回所需的路径信息，不授予后续访问权。校验 `cwd` 本身不限制命令运行后能访问哪些路径，隔离范围见[架构约束](./architecture.md#4-约束与权衡)。

| `op` | 主要输入 | 输出 |
| --- | --- | --- |
| `fs.path` | `path` 和 `mode` | `realpath` 要求目标存在。`targetPath` 按[最近存在的父目录](../../packages/ohbaby-agent/src/utils/path-canonicalize.ts#L61)解析真实路径，再拼回全部缺失段。`resourcePath` 只用于比较资源身份。返回 `path`，资源键不能用来打开文件 |
| `fs.targetPaths` | 可选，`items` 为 1 至 16 个 `{root, path}` | `results` 与输入同序等长，每项是 `{path}` 或 `{error}`，见下文 |
| `fs.stat` | `path, noFollow` | `kind, version`，宿主据此恢复文件类型、大小、时间和身份 |
| `fs.pathStat` | 可选，`path` 和 `mode` | `path`，另附 `kind, version` 或 `error`，见下文 |
| `fs.mkdir` | `path, recursive` | 成功返回空对象 |
| `fs.readdir` | `path` | 分批发 `entries` 事件，每项含名称和类型。结束时返回已发条目数 `count`，另用可选 `skipped` 统计跳过的非 UTF-8 名称。旧执行器省略此字段时按零处理，不能用替换字符生成路径 |
| `fs.read` | `path, mode` 和对应读取预算，可附预期版本、文件身份、`noFollow` | `fileChunk` 事件给出 `offset, base64`。最终返回 `startByte, sizeBytes, version, eof`，分别表示起点、实际返回字节数、版本和是否读到末尾 |
| `fs.readSnapshot` | Linux 可选，传入 `path, expectedDeviceInode, startLine, lineLimit` | 复用 `fileChunk`，返回 `startByte, sizeBytes, scannedBytes, stopReason` |
| `fs.writeAtomic` | `path, sizeBytes`、可选 `previous, mode, base64` | 可发 `writeProgress`，提交成功返回 `version, sizeBytes`，可附 `metadataWarning` |
| `search.grep` | 搜索目标、模式、包含条件、大小写、上下文和结果预算 | 通过 `matches` 或 `fileCounts` 分批返回匹配位置、内容或文件计数 |
| `search.glob` | 搜索目录、路径模式和忽略规则 | 通过 `paths` 分批返回相对于搜索目录的路径 |

**批量解析路径。** 声明 `fs.targetPaths` 的执行器在一个工作位内依次解析各项，规则与 `fs.path` 的 `targetPath` 相同，重复项也各有结果。宿主目前只用它解析敏感路径，并且只在已有元数据访问权的接口上使用。请求不含审批模式或敏感分类，结果也不授予访问权。

```jsonl
{"type":"request","id":7,"op":"fs.targetPaths","params":{"items":[{"root":"/","path":"/home/pi/.ssh"},{"root":"/","path":"/home/pi/.aws"}]}}
{"type":"result","id":7,"value":{"results":[{"path":"/data/keys"},{"error":{"code":"EACCES","message":"Permission denied","origin":"os"}}]}}
```

- 单项失败放在该项的 `error` 中，字段与[错误帧](#36-错误模型)的 `code, message, path, syscall, origin` 含义相同，不影响其他项。`path` 与 `error` 必须恰好出现一个。宿主逐项核对绝对路径和 Windows 盘符，数量或结构不符按协议损坏处理。
- 每项开始前检查取消。取消使整个请求返回 `CANCELLED`，不交付部分结果。各项依次查询，整批不是同一时刻的文件系统快照。
- 空批、超过 16 项或字段无效时，整个请求返回 `EINVAL`。对于这个操作，请求级 `LIMIT_EXCEEDED` 只表示整批请求或回复超过发送预算。宿主仅在此时减半重查，丢弃原批，剩一项时改用 `fs.path`。其他失败不重试，也不改用单查。
- 未声明此能力的执行器继续逐条使用 `fs.path`。旧宿主不受影响。

**合并路径与状态。** 声明 `fs.pathStat` 的执行器在一次请求里先按 `fs.path` 解析，再对解析结果执行 `fs.stat`，检查和错误与分开请求相同。`mode` 为 `realpath` 时状态查询跟随链接，用于确认工作区目录。为 `targetPath` 时按 `noFollow` 查询，用于核对操作目标。其他取值返回 `EINVAL`。响应不含正文、资源键或权限结论。宿主只在已有元数据访问权的接口上使用。

```jsonl
{"type":"request","id":8,"op":"fs.pathStat","params":{"root":"/","path":"/srv/app/new.txt","mode":"targetPath"}}
{"type":"result","id":8,"value":{"path":"/srv/app/new.txt","error":{"code":"ENOENT","message":"No such file or directory","origin":"os"}}}
```

- 路径解析失败时整个请求返回错误，包括悬空链接的 `ENOENT`。只有 `path` 已返回、`error.code` 为 `ENOENT` 时才表示目标缺失。其他 `error` 按原状态查询的失败处理。
- `error` 与 `kind, version` 必须恰好出现一组，否则按协议损坏处理。`error` 的字段与[错误帧](#36-错误模型)含义相同。
- 宿主先比较 `path`，再看状态。工作区改指时仍报告目录已改变，不采用新目录的状态或错误。
- 两步之间检查取消。它们不是原子操作，不能代替后续的路径复查、持锁复核或打开时的身份核对。
- 请求失败后不重发，也不改用分开的查询。未声明此能力时使用 `fs.path` 和 `fs.stat`。Shell 写入要在两步之间登记监听，始终分开查询。

**读取与版本。** `version` 和 `previous` 沿用 [FileVersion](../../packages/ohbaby-agent/src/tools/utils/file-versions.ts#L17) 的五个十进制字符串，依次为设备号、文件号、大小、修改时间和状态变更时间，时间以纳秒计。宿主不得经浮点数往返转换版本。执行器读取前检查身份和预期版本，读取后复查。宿主核对块偏移连续、返回长度与最终回执相符，文件变化时丢弃本次不一致的数据。偏移均从文件第 0 字节开始计算。

| `fs.read` 的 `mode` | 读取范围 |
| --- | --- |
| `bytes` | 从 `offset` 开始，最多返回 `limit` 字节。要求读取完整文件的调用方还要检查 `eof` |
| `lines` | 首次从 `startLine` 行开始，行号从 1 算起，最多 `lineLimit` 行和 `byteLimit` 字节。续读改传 `offset`、是否续接半行的 `partial` 和预期版本，续接的半行算一行。宿主负责分页与展示 |
| `writeTarget` | 从头[检查整个目标的文本有效性](../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L463)，结果附 `bom`。文件超过 `previewBudget` 字节时不传预览内容，仍要完成检查。宿主负责 Edit 的文本匹配和差异预览，不为备份额外读取原文 |

**续读游标只在宿主解析。** 远端游标按 `fsId` 和规范路径键区分目标，旧本机游标只适用于本机。换通道后重新核实授权、目标和版本。执行器在实际打开的文件上[检查续读位置](../../packages/ohbaby-agent/src/tools/utils/read-file-page.ts#L128)，拒绝越界、切断 UTF-8 字符或 CRLF、与半行状态不符的偏移。无须在远端保存分页状态。

**Linux 文本快照。** 仅当目标端在 protocol 1 的 `capabilities` 里声明 `fs.readSnapshot` 时，宿主才能请求快照。宿主先核准单个文件，传入同一个规范路径作为 `root` 和 `path`，用十进制字符串传递设备号和文件号。执行器核实普通文件类型、挂载类型与打开对象的身份。当前支持 procfs 的 `/proc/cpuinfo`、sysfs 的 `/sys/class/thermal/thermal_zone<N>/temp` 所指的实际文件和 `/sys/firmware/devicetree/base/model`。文本 Read 解析到 Linux 的 `/proc/` 或 `/sys/` 下其他文件时，直接说明暂不支持，不打开内容。旧执行器缺能力时仅此操作提示升级，不重试 `fs.read` 或 Shell。旧宿主仍按原协议读取普通文件。

下面用一条返回 `45000` 和换行的温度样例说明。假设设备报告的长度是 4096，实际读取了 6 字节。设备号、文件号和温度值均为示例。

```jsonl
{"type":"request","id":42,"op":"fs.readSnapshot","params":{"root":"/sys/devices/virtual/thermal/thermal_zone0/temp","path":"/sys/devices/virtual/thermal/thermal_zone0/temp","expectedDeviceInode":{"dev":"7","ino":"42"},"startLine":1,"lineLimit":2000}}
{"type":"event","id":42,"kind":"fileChunk","data":{"offset":0,"base64":"NDUwMDAK"}}
{"type":"result","id":42,"value":{"startByte":0,"sizeBytes":6,"scannedBytes":6,"stopReason":"eof"}}
```

- `startLine` 从 1 开始，`lineLimit` 为 1 至 20,000。执行器从头顺序读取，短读后继续，实际读到 0 字节才能确认 EOF。跳行和预读均计入 `scannedBytes`，最多扫描 64 MiB。
- 首块从 `startByte` 开始，偏移连续。分块原始字节数之和等于 `sizeBytes`，最多 50 KiB。三个计数均为非负安全整数，`startByte + sizeBytes ≤ scannedBytes`。只有选区确实到达末尾才返回 `eof`，此时等式成立。行数和字节限制分别返回 `lineLimit`、`byteLimit`。尚未选中任何可用内容就耗尽预算时返回 `LIMIT_EXCEEDED`。
- 设备树型号只允许一个非空 UTF-8 字符串，末尾可带一个 NUL。执行器有界收齐并验证后才发整份原始属性。宿主复核起点为 0、实际 EOF 和完整字节，再去掉展示用的尾零、选择行号。其他文本仍拒绝 NUL。
- 宿主把行号和提示计入 50 KiB。即使回执为 `eof`，展示也可能截断。长行截断提示为 `[Snapshot truncated; last line is incomplete. Read again for a new sample.]`。快照不产生游标或编辑版本，后续读取重新采样，不作为写入、预览、摘要或写后核查依据。
- 从获准开始读取起，排队、打开和读取合计最多 5 秒，外层工具提前截止时随之停止。执行器同时容纳一个快照读取进程。父进程仅在子进程成功退出后交付分块和终帧。取消或超时会中断读取，未确认退出时保留名额。普通读取不等待快照名额。

**写入。** 小文件直接带 `base64`，空文件传空串，解码后长度必须等于 `sizeBytes`。省略 `base64` 表示后续按块发送，要求 `sizeBytes > 0`。省略 `previous` 只允许新建。对已有文件，`previous` 使用宿主为这次操作固定的完整版本。即使首次 Write 没有先 Read，也不能在审批后用刚读到的新版本替换审批依据。目标已变化或消失均报告版本冲突。同一远端账号的执行器按目标规范路径共用[跨进程提交锁](./architecture.md#多个执行器如何提交文件)。

**多级新建。** [Write](../../packages/ohbaby-agent/src/tools/write.ts#L63) 可能先用 `fs.mkdir` 创建缺失的父目录。只能创建到已批准文件的父目录为止，逐级核对实际路径，不能重建已失效的工作区根。若建目录后撤权或失联，未发出文件内容也可能已经创建目录。分开报告两步结果，不自动删除目录。

下面将六个字节分成两块演示。每行是一个独立帧的 JSON 正文，实际传输没有换行分隔符。执行器写完第一块后报告进度，最后一块写入后直接返回提交结果。

```jsonl
{"type":"request","id":2,"op":"fs.writeAtomic","params":{"root":"/srv/app","path":"/srv/app/note","sizeBytes":6}}
{"type":"event","id":2,"kind":"writeChunk","data":{"offset":0,"base64":"YWJj"}}
{"type":"event","id":2,"kind":"writeProgress","data":{"writtenBytes":3}}
{"type":"event","id":2,"kind":"writeChunk","data":{"offset":3,"base64":"ZGVm"}}
{"type":"result","id":2,"value":{"sizeBytes":6,"version":["7","42","6","1000000000","1000000000"]}}
```

- `writeChunk.offset` 从 0 开始，必须等于已接收的原始字节数。块不能为空，不能超过总长。执行器依次写同目录临时文件，再回报累计 `writtenBytes`，可合并回报。该值不能倒退或超过已发字节数。
- 已发字节减去已确认字节不得超过 `writeWindowBytes`。剩余额度不足一块时缩小下一块，额度为零才等进度。执行器写完当前已接收的块就回报进度，不能等下一块到达才反馈。最后一次进度可以由最终结果代替。
- 写满后执行器在锁内复查取消状态、目标路径和完整版本或仅新建条件，再[原子提交](./architecture.md#大文件如何分块写入)，无额外提交帧。原子操作开始后只按实际结果收尾，迟到的取消或数据块不能改变提交结果。进度达到总长也不代表提交成功。已发布后读取元数据失败，沿用[现有警告语义](../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L680)，不能把已提交改报为写入失败。

**读取身份。** 工具的正文请求以获准的规范文件或目录为 `root`，`path` 或 `target` 与它相同。`fs.read` 沿用 `noFollow` 和 `expectedDeviceInode`，其中 `dev`、`ino` 直接取自版本的前两个十进制字符串。执行器声明 `fs.readIdentity` 时，`fs.readdir`、`search.glob`、`search.grep` 也接收 `expectedDeviceInode`。Linux 和 macOS 在打开后核对身份，按目录句柄逐级访问子项，不跟随递归途中的链接。未声明能力时，目录枚举和搜索保留原有范围，禁止扩大到工作区外重试。

**搜索。** 宿主传递可序列化的[搜索范围和排除规则](../../packages/ohbaby-agent/src/sandbox/search.ts#L12)。执行器在遍历和读取前检查实际目标。无法表达或落实过滤条件时拒绝请求。Grep 搜索目录时先排除二进制文件，再发布该文件的命中。[Grep](../../packages/ohbaby-agent/src/tools/utils/ripgrep-search.ts#L52) 返回 `binaryFileCount` 和可选的 `restricted`。[Glob](../../packages/ohbaby-agent/src/tools/utils/ripgrep-files.ts#L57) 只匹配路径，无需读取文件内容。

宿主下发 `excludeTrees`、`excludeFiles` 和 `excludeNames`，支持读取身份的新端还可接收 `excludedFileNames` 中的文件名、前缀、例外和后缀。Grep 的正文、文件名、计数三种模式都先过滤再打开文件。旧宿主没有传文件名规则时，执行器沿用原有排除项。

执行器声明 `search.partial` 且宿主递归搜索时传入 `allowPartial: true`，最终回执才会带布尔值 `partial`。例如 `{"binaryFileCount":0,"restricted":true,"partial":true}` 表示策略限制了范围，范围内还有无法访问的后代。即使没有命中，工具也要提示未扫完，此时 `scanComplete` 为假。没有触及展示上限时，`displayLimited` 仍为假。只有策略过滤时，允许范围内的扫描仍可完整。明确请求的目录或文件被拒、目标变化、取消、协议错误都会结束请求。未协商部分结果时，拒访仍报错。

两类搜索达到匹配数或输出预算时，都在 `result` 中用 `stopReason` 说明提前结束的原因。批量结果按[分块预算](#31-帧和消息)拆批。目录项或搜索记录若不可拆分且单条仍超过发送预算，首轮只给当前请求返回 `LIMIT_EXCEEDED`，不发送半条记录或关闭通道。没有完成扫描时不能以零命中代替错误或截断说明。

### 3.4 命令与取消

`exec` 接受本次已审批的 [PreparedCommand](../../packages/ohbaby-agent/src/execution/types.ts#L168)。`file` 为解释器绝对路径，`args` 为有序参数，`cwd` 为本次工作目录。`env` 只包含明确的环境变更，字符串代表设置，`null` 代表移除，省略的键不变。执行器按[目标环境规则](./architecture.md#远程工作区的命令环境)启动，不重写命令、不切换解释器。

下例中，退出码 1 是命令的结果。主进程退出后，最后一段标准错误仍会送达。

```jsonl
{"type":"request","id":3,"op":"exec","params":{"root":"/srv/app","file":"/bin/bash","args":["-c","echo failed >&2; exit 1"],"cwd":"/srv/app","env":{}}}
{"type":"event","id":3,"kind":"exit","data":{"exitCode":1,"signal":null}}
{"type":"event","id":3,"kind":"stderr","data":{"base64":"ZmFpbGVkCg=="}}
{"type":"event","id":3,"kind":"outputClosed","data":{"outputComplete":true}}
{"type":"result","id":3,"value":{"exitCode":1,"signal":null,"outputComplete":true,"cleanup":"confirmed","terminatedChildren":false}}
```

- `stdout`、`stderr` 分别携带原始字节。每路按顺序交付。两路都结束或被截断后发一次 `outputClosed`，之后不再发输出。`exit` 与 `outputClosed` 先后不限。正常路径等 `result` 到达，应用清理状态后再通知宿主一次 `close`。启动失败、断线或收尾超时按[已知状态收尾](./architecture.md#命令的输出与清理通知)，不无限等待。
- 宿主调用 `closeOutput()` 提前停止交付时，标记输出不完整，仍继续读帧和处理清理确认。最终回执不能把本地已丢失的输出改成完整。
- 主进程退出就清理本请求的受管后代，同时收取剩余输出。转入后台不会触发清理。最终结果分别保留退出码或信号、输出完整性、清理是否确认和是否主动终止了后代。清理取 `confirmed` 或 `unconfirmed`。确实无法获取退出状态时保留空值，不能推断为 0。
- 宿主发送 `{"type":"cancel","id":3}` 时不再排入该请求的新数据块。请求尚未发出就本地取消。已发出时，取消不能越过原请求，但可越过尚未发送的后续数据块。执行器在排队前登记，取消排队中的请求后不得再启动。重复取消不重置时限。
- **取消看实际结果。** 启动前取消、读取或搜索被取消、写入在提交前取消，返回 `error/CANCELLED`。命令已启动则限时收尾并返回 `result`，宿主保留用户停止或超时的原因。取消赶不上已完成的操作时返回原结果。已发布的文件不能因迟到的取消而撤销。
- `stop()` 等待到期只结束本次等待，不能删除仍在收尾的请求或关闭共享通道。最终确认到达时更新任务。只有收到终态或确认通道失效并完成收尾后，才释放本请求的通道引用。仍未确认的清理状态留在宿主记录中。

### 3.5 心跳和通道失效

握手通过后，双方使用同一个间隔 `T = heartbeatMs`。本端连续 T 没有发出完整帧时发送 `{"type":"ping"}`。收到任意合法完整帧都刷新对端活性，收到心跳无需回复。首轮联调按连续 3T 未收到完整帧判定失联，压测时复核慢盘和大量输出下会不会误判。用本端单调时钟计时，无需两台机器校时。握手等待、心跳失联和单条命令超时各自独立。

单帧和积压的字节都可能挡住后续控制消息。例如 `T = 5 秒` 时，按 64 KiB/s 传输接近 1 MiB 的一帧约需 16 秒，超过 15 秒的失联线。两端同时限制写端积压，按[弱网联合验收](../ssh/test.md#2-关键场景critical-scenarios)复核发送预算、最低验证速率和取消延迟。不能靠零星字节或残帧续期。

宿主[长暂停](../ssh/architecture.md#休眠和唤醒)和协议失联分别处理。暂停恢复后，若内联写入帧或末块尚未交给写端，撤回该帧。分块请求已开始时，在仍可写的原通道上发送 `cancel`，让执行器清理临时文件。若可提交帧已交出，继续接收原回执，不把取消意图当作未提交的证据。

输入结束、读写失败、失联或通道协议损坏时，双方停止发送新业务。执行器按[生命周期](./architecture.md#执行器生命周期)限时清理临时文件与受管子进程。即使心跳超时先于读回调到达，宿主仍要在[关闭期限](../ssh/non-functional.md#失败时清理到哪一步)内按序处理原通道上可信的完整帧，再结束未决请求。协议损坏后不尝试跳过坏帧寻找回执。已收到的最终结果不变。

### 3.6 错误模型

**先判断还能否可靠地定位请求。** 有效业务请求的失败只影响原编号。协议本身已无法可靠解释时，停止使用整条通道，不猜测消息边界。

```json
{"type":"error","id":4,"code":"ENOENT","message":"文件不存在","syscall":"open","path":"/srv/app/missing.txt"}
```

| 情况 | 处理 |
| --- | --- |
| 版本不兼容 | 仅握手返回 `PROTOCOL_MISMATCH` 后结束通道 |
| 操作不可用、参数无效、并发名额已满 | 分别返回 `UNSUPPORTED`、`EINVAL`、`BUSY`。不启动该操作 |
| 等待提交锁超时或被取消 | 分别返回 `BUSY`、`CANCELLED`，清理本次暂存内容。加锁失败则返回对应错误，均不提交 |
| 文件系统错误 | 保留 Node 风格的 `ENOENT`、`EEXIST`、`ENOTDIR`、`ELOOP`、`EACCES`、`ENOSPC` 等。可附目标路径和系统调用名 |
| 预期文件版本或身份不符 | 返回 `VERSION_CONFLICT`，停止本次读写。仅新建时目标已存在用 `EEXIST` |
| 原子操作开始前数据块无效或传输超限 | 当前写入返回 `EINVAL` 或 `LIMIT_EXCEEDED`，清理暂存内容。其他请求继续 |
| 命令未能启动、操作确实被取消、其他未分类失败 | 分别返回 `SPAWN_ERROR`、`CANCELLED`、`INTERNAL`。命令启动后的非零退出码不走这条路径 |
| 帧长为零或超限、非法 UTF-8 或 JSON、非法消息类型或方向、请求编号重复或无效、首帧非握手或重复握手 | 终止通道，不给不可信的编号发送错误。缺少必要结果字段、同号重复终态也按协议损坏处理 |

错误帧可携带 `origin`。实际 I/O 错误用 `os`，执行器明确拒绝的路径约束用 `constraint`。例如，两者都可能返回 `EACCES`。来源缺失或无法识别时，宿主保留错误码，不根据诊断文字推断来源。旧宿主忽略这个可选字段。

`code` 供程序分支，`message` 只供诊断。收到未知错误码时保留原码，按该请求失败处理。诊断不回显整帧、凭据、环境变量或文件内容。已经结束的编号若收到对向在途的 `cancel` 或 `writeChunk`，直接丢弃，不重开请求，也不影响其他请求。

**回执缺失由宿主判断。** 以下状态不增加线上消息类型。可能已经执行的写入、建目录和命令都不自动重发。建目录的回执丢失时，先查询实际目录状态。

| 宿主掌握的证据 | 对外结果 |
| --- | --- |
| 请求尚未交给通道写入 | 确定未发送 |
| 分块写入的最后一块确定未交给写端，因长暂停撤回或通道已失效 | 本次写入未提交，保留原文件，提示重新发起。远端可能需要清理临时文件 |
| 已交出完整小文件或最后一块，未收到最终回执 | 写入结果未知。宿主保留本次核查记录，不自动重发 |
| 命令可能已发出但未收到最终回执 | 保留已知退出码和已收到的输出。缺失的执行结果、输出完整性或清理确认不能补成成功 |
| 读取、列目录或搜索途中失联 | 返回未完成。部分内容不能冒充完整读取、完整列表或零命中 |

## 4. 数据归属与责任（Data Ownership & Responsibility）

| 数据 | 创建、更新与释放 |
| --- | --- |
| 握手信息与心跳 | 执行器报告本次能力，宿主校验。双方各自维护活性时间，通道结束即失效 |
| 调用归属与取消 | 宿主分配编号并核实会话权限。执行器按请求管理取消状态，结束时移除活跃记录。旧通道的编号不能控制新通道 |
| 文件与搜索 | 宿主处理文件版本、预览和写入核查。执行器持有文件句柄、暂存新内容的临时文件与扫描缓冲，单次操作结束后释放。两端均不另存远端旧文件 |
| 命令与输出 | 执行器跟踪受管进程并报告观察结果。宿主管理任务编号、超时、日志和未确认记录，保留[清理与输出各自的状态](./data-model.md#命令何时结束) |

首批本地管道验证以 `hello` 作为真实的环境查询。用逐字节输入、错误版本、并发取消、迟到的数据块和丢失的写入回执检查上述边界。涉及文件和命令的行为与[现有本机实现](../../packages/ohbaby-agent/src/execution/local.ts)对照。
