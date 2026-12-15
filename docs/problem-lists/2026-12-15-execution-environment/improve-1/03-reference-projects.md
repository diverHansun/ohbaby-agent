# 03 · 参考项目与取舍

以下路径以本地 `code-cli/` 为起点，版本取自 2026-12-15 的各仓库。它们用于核对设计，ohbaby 的构建和测试均可独立完成。

| 项目和源码 | 观察 | 在 [02](02-optimization-plan-and-change-scope.md) 中的取舍 |
| --- | --- | --- |
| Pi Coding Agent · `e5f16d57a` · `pi/packages/coding-agent/src/core/tools/{read,write,edit}.ts` | 每个工具按需声明操作。本机直接调用 Node.js。`Edit` 在工具内计算替换和差异 | 3A 沿用薄封装和宿主编辑。沿用 ohbaby 已有的版本复查、原子替换和备份，三个工具共用环境入口 |
| Pi Durable · 同版本 · `pi/packages/durable/src/env/index.ts`、`pi/packages/durable/src/env/node.ts`、`pi/packages/env/test/differential.test.ts` | `ExecutionEnv` 组合文件系统和 Shell。对照测试将同一组操作交给不同实现并比较结果 | 步骤 1 采用统一入口，步骤 4 用本机和测试替身验证目标选择。无需引入 Pi 的实现或启动守护进程 |
| Pi 搜索 · `pi/packages/coding-agent/src/core/tools/grep.ts` 的 `GrepOperations` | 替换文件操作后，该工具仍启动本机 ripgrep | 3B 将搜索本身交给 `search`。这样替换环境时可以继续复用同一工具 |
| DeepSeek Harness · `bb6cdc38265` · `deepseek-harness/packages/fs/tool-fs/src/{exec-host,edit}.ts`、`deepseek-harness/packages/ssh/subprocess-ssh/src/index.ts` | `CallFileSelection` 按调用选择文件能力，`editText` 可将替换交给目标端。进程通过句柄管理 | 步骤 2 和 3C 借鉴按调用选择与进程句柄。3A 保留一份编辑算法，接受将来远程编辑要传送原文和新内容的成本 |
| 路径查询 · `pi/packages/durable/src/env/index.ts` 与 `codex/codex-rs/exec-server/src/{local_file_system,remote_file_system}.rs` | Pi 提供 `FileSystem.canonicalPath`，Codex 在文件系统实现中提供 `canonicalize` | 步骤 2 让文件系统提供真实路径等事实，保留 ohbaby 的顶层边界检查。资源标识与可打开路径仍分开 |
| Codex · `8b7448bd14` · `codex/codex-rs/exec-server/src/environment.rs` 的 `Environment` | 环境组合 `ExecutorFileSystem` 与 `ExecBackend` 等能力 | 步骤 1 采用按职责组合的做法。现有 RunManager 和租约已经负责生命周期，无需再加一套管理器 |
