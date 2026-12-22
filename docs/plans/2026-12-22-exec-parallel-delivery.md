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
