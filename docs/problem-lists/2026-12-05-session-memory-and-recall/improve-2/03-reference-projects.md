# 3. 参考项目对标与取舍（improve-2：跨次压缩继承 `<read-files>` / `<modified-files>`）

> 源码核查基线：`/Users/hansun025/Projects/code-cli/` 下的 `pi`、`Step-Code`、`claude-code`、`kimi-code`、`ZCode`、`opencode`。

| 参考项目 | 源码锚点 | 做法亮点 | 本轮取舍 |
| :--- | :--- | :--- | :--- |
| **Pi (`coding-agent`)** | `pi/packages/coding-agent/src/core/compaction/compaction.ts:60,874`；`utils.ts:31,68`（`computeFileLists`） | 仅从非 hook 的已知 typed `details` 继承 `readFiles`/`modifiedFiles` 并与本轮合并；`computeFileLists` 先合并写与改，再从读列表扣除已改文件。 | **借鉴**：typed 元数据跨代继承 + `read \ modified` 互斥；**补强**：Pi 只读工具调用结构无法判定执行成功，本轮依托 `ohbaby-agent` 持久化终态额外过滤失败与 `dry_run`，并加 recency 排序与条数/字节双限。 |
| **Step-Code** | `Step-Code/packages/coding-agent/src/core/compaction/compaction.ts:77,992`；`utils.ts:62` | 同 Pi 的 typed details 继承与 `computeFileLists`。 | **借鉴**：仅认结构化 typed 字段，不解析正文 XML。 |
| **ZCode / Kimi-Code / Claude Code** | `ZCode/apps/zcode-cli/docs/design/v2/rewind-compact.md:12,55`；`ZCode/docs/file-summary-safe-rewind.md:14`；`kimi-code/.../fileHistoryService.ts:54`；`claude-code/src/utils/fileHistory.ts:88` | 全部彻底解耦「压缩文件清单」与「文件撤销快照」；5 家参考项目均不解析通用 `bash` 命令进文件清单（ZCode 显式标 `bash_ignored`）。 | **严格遵循**：坚决不做通用 `bash` 解析（仅复用已有零误报 `simpleReadPath` 观察事实）；坚决不把 `<modified-files>` 绑定 `/rewind files`。 |
| **Claude Code** | `claude-code/src/services/compact/compact.ts:545,1467` | Full Compact 后按访问时间重读 Top-5 文件内容作为附件（单文件 5K、总 50K tokens）。 | **暂不引入**：`ohbaby-agent` 已有最近 20K 原文尾，压缩后重读 5 份源码会挤占窗口并引入高波动，优先用轻量 `<read-files>` / `<modified-files>` 索引让模型按需 `read`。 |
| **OpenCode (V2)** | `opencode/packages/core/src/session/compaction.ts:199` | 依赖摘要模型列出最多 15 个 `## Relevant Files`。 | **互补**：`ohbaby-agent` 摘要提示词已有 `## Relevant Files`（最多 15 个语义重点），本轮用确定性 `<read-files>` / `<modified-files>` 补齐完整操作轨迹，双轨互补。 |
