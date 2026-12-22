# Improve 06–08 的四个开发工作树

2026-12-22。以 `temp/remote-execution` 的 `f0db99f2` 为代码起点，先在集成树提交本轮规划，再从这个提交创建四个分支。已有 Bash、SSH 登录和执行器分支保留原状。集成树只接收验收过的提交，不推送、不合入 main。完整依赖见[分批指南](./2026-12-21-ohbaby-exec-implementation.md)。

## 分工

每个目录名也是 `codex/` 后的分支名。下文 `remote/`、`ssh/` 位于 `packages/ohbaby-agent/src/execution/`。

| 工作树 | 唯一写入范围 | 交付 |
| --- | --- | --- |
| ohbaby-08-rust | `packages/ohbaby-exec/daemon/` 下 Rust、Cargo.toml、Cargo.lock 和进程测试 | [08-B](./2026-12-22-improve-08-ssh-deployment/README.md) 受管入口、安装维护和使用锁 |
| ohbaby-07-pack | 构建脚本、工作流、npm 元数据、pnpm 锁、发行清单、`remote/pipe.test-utils.ts`、发行测试和 CLI 安装测试 | [07](./2026-12-22-ohbaby-exec-release.md) 交付程序与摘要。只读 Cargo 版本，平台依赖调整交 Rust 分支 |
| ohbaby-06-tools | 调度、工具、权限、Sandbox、任务、核查记录、`execution/types.ts`、`remote/environment.ts` 及文件、搜索、命令适配器和对应测试 | [06](../problem-lists/2026-12-22-exec-host-integration/README.md) 先完成 A，再分提交完成 B 和 C，管道使用受控绑定 |
| ohbaby-08-ssh | `ssh/`、`remote/client.ts`、`remote/protocol.ts` 及连接与部署测试 | [08](./2026-12-22-improve-08-ssh-deployment/README.md) A 传输、B 宿主、C 复用，D 贯通实际工具。保持协议 v1 |

各树独立安装依赖、构建 `target/` 和 `bin/`。跨分支需求先约定，由所属分支提交一次。不要复制未提交的代码或共用构建目录。

## 最小接口

- **07 → 宿主。** 通过 `ohbaby-exec/package.json` 定位 npm 包。包根 `bin/manifest.json` 为 `{version, targets: [{platform, arch, path, sha256}]}`。路径相对包根，如 `bin/linux-arm64/ohbaby-exec`。版本来自 Cargo，摘要为小写十六进制。宿主自行验证字段和字节，发行测试显式使用解包程序。Linux 用 musl。日常安装测试不算实包通过。
- **宿主 → Rust。** 无参数保留原开发管道。实际安装根取远端绝对 `OHBABY_HOME` 或账号的 `~/.ohbaby`，再加 `execute/`。每个副本随机分配 32 位小写十六进制 id。程序相对路径为 `copies/<id>/ohbaby-exec`（Windows 加 `.exe`），使用锁为 `locks/<id>.lock`。宿主原路径启动，参数依次为 `--managed ROOT ID`。试启动也用该入口。专用回退追加 `--fallback`。ROOT 是绝对安装根，禁止模型传入。
- **安装记录。** 根下 `install.json` 为 `{format:1,current,previous,pendingCleanup}`，前两项为副本或 null。副本为 `{id,version,platform,arch,path,sha256}`，path 用相对路径和正斜杠。待清理项只记 id 数组。记录不存在按首次安装处理，未知格式或损坏不改。副本锁先于 Linux 监护持有。
- **一次性维护。** 参数为 `--maintain ROOT ID`。从 stdin 读取单个有界 JSON 至 EOF。发布请求为 `{op:"publish", current, previous, candidate, keep}`，current 和 previous 为宿主原先观察到的 id 或 null，candidate 为本程序副本，keep 为核实健康的备用 id 或 null。回收请求为 `{op:"collect", id}`。仅输出一条 JSON `{status:"ok"|"changed"|"busy"}` 并正常退出。其余错误非零退出。宿主负责版本判断，Rust 持安装锁复核并原子发布。维护不改 v1。
- **06 ↔ 08。** 06 负责选定目录和调用级授权，08 按 [SSH 接口](../ssh/dfd-interface.md)提供 `acquire(target, signal, checkAccess)`。逐人检查身份和授权。返回的 `client`、`check`、`revoked`、`retain` 与 `release` 用于绑定已有 `remoteExecution`。单次撤权不能关闭共享通道。08-D 用受控绑定，09 才读真实会话。

## 验收和合并

```mermaid
flowchart TD
    F["规划快照和接口约定"] --> R["08-B Rust · 启动与锁"]
    F --> P["07 · 编译和打包"]
    F --> T["06 · 调度、命令和文件"]
    F --> H["08 宿主 · 传输、部署和复用"]
    R --> A["① 多进程与无参管道通过，合 Rust"]
    A --> B["② 07 同步、重建、双 Linux 验包后合入"]
    P --> B
    T --> C["③ 06 同步、复跑真实管道后合入"]
    B --> C
    H --> D["④ 08 宿主同步，复测 5A 和 A 至 C，再做 08-D"]
    C --> D
    D --> E["双 Linux 实机通过后合入临时分支，再进入 09"]
```

1. 每批自测、独立审查、修正后提交。开发树先合入临时分支最新提交，复测合并结果，再由集成树快进到该提交。基线前移则重新同步。06 的独立管道验证不依赖 07，图中顺序用于串行合入。
2. 07 记录来源提交、清单和实际摘要。08-D 从同一包取程序，在隔离目录验证 Linux x64、ARM64 的安装、复用、撤权、取消、升级竞争、休眠失联和清理。禁用调试版兜底。Rust 返工时重新构建、核对摘要、复跑相关验收。
3. 失败留在原分支修复，记录通过、失败、未测及原因。未测不算通过。首发前再用同一份四平台候选复验，程序字节变化时重跑对应部署和会话场景。阶段验收按 [06](../problem-lists/2026-12-22-exec-host-integration/improve-1/04-test-and-acceptance.md)、[07](./2026-12-22-ohbaby-exec-release.md)、[08](./2026-12-22-improve-08-ssh-deployment/improve-1/04-test-and-acceptance.md) 记录。

## 本轮验收记录

从规划提交 `a6fbf298` 分出四个工作树。临时集成分支已合入四个分支，代码截至 `c8acfed1`。公开 CI 分支只接收构建和测试所需的代码快照，未附本轮规划、个人设备配置或密钥。测试结束已删除该远端分支，GitHub 仍保留运行记录。未发布 npm 包，未合入 main。

| 批次 | 主要提交 | 证据 |
| --- | --- | --- |
| 08-B Rust | `6999a27d` 至 `cc0f5aa7` | 四个平台合计 134 项原生测试，含进程强杀、共享锁、打开状态下替换安装记录和回退争用 |
| 07 | `28fcea2d` 至 `b1b45bd1` | [构建、验包和安装记录](./2026-12-22-ohbaby-exec-release.md) |
| 06 | `78a60ac5`、`ee29cbb1`、`06365813`、`9022fe50`、`d1f6a9d1` | [工具与权限联验](../problem-lists/2026-12-22-exec-host-integration/improve-1/05-acceptance.md)和下文的本机回归 |
| 08-A 至 C 宿主 | `7572c8f4`、`08205d0b`、`6abcb36b`、`c50c6d7b`、`2598886f` | 每条连接核对身份后再交接。验证暂停、取消、迟到回执、并发发布和副本修复 |
| 08-D | `cd48c7ff`、`aca15672`，最终联验 `c8acfed1` | 同一候选包的四平台复验、双 Linux 回环 SSH 和跨设备实测 |

### 同一候选包的联验

[最后一次 GitHub Actions](https://github.com/diverHansun/ohbaby-agent/actions/runs/51050501699) 使用快照 `a59a7a61`，四个任务均通过。各端解包前核对 `ohbaby-exec-0.1.0.tgz`，SHA-256 为 `7337e7f7bb9b16b235fc9af9b765469774a8cedd590618d7db6573cef3a3f0e6`。沿用 07 的程序字节和摘要。本轮比 07 记录多测一项工具参数展示。

| 平台 | 解包及工具联验通过 / 跳过 | SSH 与连接专项 |
| --- | ---: | --- |
| Linux x64 | 65 / 6 | 62 项通过 |
| Linux ARM64 | 65 / 6 | 62 项通过 |
| macOS ARM64 | 62 / 9 | 未测真实 macOS SSH 服务端 |
| Windows x64 | 52 / 19 | 另在 Windows 台式机验证两次启动只上传一次 |

Linux 回环用隔离的 OpenSSH 服务，树莓派和 Windows 台式机从 macOS 经真实网络访问。下表记录从同时申请两份租约到可用的耗时。最后一列从释放最后一份租约前计时，包含关闭连接和重新登录确认独占锁的时间，给出上界。

| 宿主 → 目标 | 安装根下 `copies/<id>/` 的 id | 准备（ms） | 确认锁已释放（ms） |
| --- | --- | ---: | ---: |
| Linux x64 → 本机回环 | `0dcdbc76b74a6477b808705afc7e3a0d` | 2,256 | 524 |
| Linux ARM64 → 本机回环 | `4dfd1cc5454f4e1b91677baa90eb14f6` | 2,355 | 562 |
| macOS ARM64 → 树莓派 Linux ARM64 | `ebe70373a3707c13ecb1b42fb5a31366` | 3,826 | 884 |

- 两会话并发读取和搜索，仅上传一份程序。撤销 A 后，A 的后台任务取消，B 仍可用。断开通道后，待审写入的旧批准失效。B 再次读取时重连并复用已安装副本。本机同名文件未变。
- 树莓派和 Windows 测试仅使用临时目录，结束时清理。Windows 路径含空格，验证了登录、部署、握手、文件状态查询和复用。写入会创建账号级提交锁，仅在可丢弃的 Linux 测试账号中启用 `OHBABY_SSH_WRITE_FIXTURE=1`，验证分块写入和拒绝旧版本覆盖。
- 硬件休眠尚未实测。暂停、丢回执和失联时序用受控用例验证。macOS 强杀执行器时有后代进程存活，已由测试回收。Windows 尚未在全新系统中验证。内存门槛只在测试中注入，生产阈值仍待低内存设备实测。

### 审核和回归

Opus 5.6 high 和 Gemini 4 Neon high 参与分批复审。授权按目录的本次添加记录区分，重新添加不会继承原批准或续读游标。长暂停或失联时撤销尚未发出的操作，结果未知的写入和命令不自动重放。

上传前远端检查磁盘并打开临时文件，成功后回复单字节 `1`。专用回退启动遇到安装锁争用，确认尚未注册和握手才返回退出码 46。宿主沿用同一副本和原期限，最多再试三次。两项都属于部署流程，不增加 v1 消息。无法判定是否发布的副本留在原位，不按文件年龄清扫。

第一轮全仓回归发现，纯本机会话也收到了 `workspace` 和 `verify_write` 的说明，128K 用例提前一轮压缩。`d1f6a9d1` 只在有执行目标的回合展示这些参数，保留完整的执行校验。原有 16 项窗口测试和新增的本机、远端、本机三轮参数切换测试通过。两位审核者复查后未发现本轮合并阻塞。

集成树通过冻结依赖安装、类型检查、35 项本机 Rust 测试和 4 项发行脚本测试。macOS ARM64 用同一份解包程序复跑，62 项通过、9 项跳过。SSH、协议客户端和上下文窗口专项 144 项通过，4 项需要单独传入设备的测试在本次命令中跳过。

在四个分支合并后的 `c8acfed1` 执行 `pnpm exec vitest run --maxWorkers=6 --minWorkers=1`，11,536 项通过，34 项跳过，1 项失败。子代理运行 51 次工具调用后没有触发预期的上下文压缩，见 [instance.integration.test.ts](../../tests/integration/core/agents/instance.integration.test.ts#L600)。在仅包含 Rust 改动、TypeScript 仍与规划基线相同的 `cc0f5aa7` 上也能复现，与[早期独立验收](../problem-lists/2026-12-22-bash-ssh-exec/improve-2/05-implementation-acceptance.md#L28)一致。本轮保留原用例和压缩策略。

### 交给 09 的内容

[09](./2026-12-22-improve-09-remote-workspaces/README.md) 负责把真实会话、目录授权、主动断开后的显式恢复接入 Web 和 TUI。08-D 使用受控的 `ExecutionTarget` 和宿主连接池。普通 Bash 中的 SSH 命令和单独测试登录都不触发部署。用户主动选择设备并浏览目录时可准备执行器，确认添加目录后才允许 Agent 使用。

09 接入时需让手动压缩、上下文用量估算和建轮时的工具清单与每步实际可见参数一致。当前仅在生命周期逐步解析工具时取执行目标标志。
