# 3. 参考项目对标与取舍（improve-1：tool-results/ 只读免审批与结构化回执）

> 源码核查基线：`/Users/hansun025/Projects/code-cli/` 下的 `claude-code`、`kimi-code`、`opencode`、`codex`、`minimax-code`。

| 参考项目 | 源码锚点 | 做法亮点 | 本轮取舍 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-code/src/utils/permissions/filesystem.ts:1043,1081,1103,1153,1661`（`checkReadableInternalPath`）；`src/utils/toolResultStorage.ts:104,137,339` | 严格区分可读内部路径与可写内部路径；先判显式 `deny`/`ask` 再判内部白名单；按 `sessionId` 隔离 `tool-results/`；保留当时发给模型的替换文本防前缀漂移。 | **借鉴**：读写彻底分离、显式 `deny`/`ask` 优先、按会话 owner 隔离；**补强**：Claude Code 的 `checkReadableInternalPath` 内部偏向词法校验，本轮额外在准备期和执行期双次做 `lstat` + `fs.realpath` containment，防软链逃逸。 |
| **Kimi-Code** | `kimi-code/packages/agent-core-v2/src/agent/toolResultTruncation/toolResultTruncationService.ts:47,54,119,234`；`tools/os/read/readTool.ts:296,307,330` | 引入 `spillExempt` 在截断入口避免读 spill 文件再次落盘；回执区分总量、保留量、保存失败与媒体，并给出 `Read`/`Grep` 下一步用法。 | **借鉴**：双层 `spillExempt` + 精准 `grep`/`read` 下一跳回执；**补强**：本轮不把 `spillExempt` 放在工具返回 `metadata` 中，而是由宿主调度器内部注入，防止 MCP 工具伪造。 |
| **MiniMax Code** | `minimax-code/packages/local-runtime-v2/src/service/turn-system/compaction/algorithm/tool-result-archiver.ts:215,353,629`（`buildReceipt`） | 只有真正拿到有效落盘引用才返回可恢复回执；回执显式标注完整性与读取方式，绝不承诺不存在的全文。 | **借鉴**：`outputFileNotice` 诚实区分 `full` / `partial`（`size-limit`/`source-truncated`/`stdio-incomplete`）/ `in-progress` / `unavailable`。 |
| **OpenCode (V2)** | `opencode/packages/core/src/tool-output.ts:15,71,83,130` | 全局 `<global.data>/tool-output/`（7 天 TTL），写失败不返回假路径，回报已显示行区间。 | **拒绝全局目录**：不适合作为 `ohbaby-agent` 的多会话授权边界；继续坚持 per-owner `<session-storage>/tool-results/`。 |
| **Codex** | `codex/codex-rs/hooks/src/output_spill.rs:45,65,94` | `HookOutputSpiller` 先从预算扣除路径 footer 再做头尾截断，写失败降级普通截断。 | **借鉴**：`persistDisplayedOutput` 与 `guardToolOutput` 保持先扣 notice 字节再截断正文，严守 64 KiB / 32 KiB 预算。 |
