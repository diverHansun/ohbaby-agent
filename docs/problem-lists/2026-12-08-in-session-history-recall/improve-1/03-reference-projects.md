# 3. 参考项目借鉴

> 2026-12-08 由子代理逐项阅读 `/Users/hansun025/Projects/code-cli/` 下的同类项目源码整理而成。行号为当时的快照。早先一轮对标见 [2026-12-05 议题的 reference-projects.md](../../2026-12-05-session-memory-and-recall/reference-projects.md)。

---

## 3.1 借鉴来源

| 项目 | 路径 | 调研范围 |
| :--- | :--- | :--- |
| opencode | `opencode/packages/core/src/session/search.ts`、`search-index.ts`、`tool/plugin/session-search.ts` | 会话检索工具的 schema、限额、索引、开关 |
| deepseek-harness | `deepseek-harness/experimental/tool-session-query/`、`.agents/notes/archived/` | 5 个 `session_*` 工具、不默认交付的决策记录 |
| Step-Code | `Step-Code/packages/coding-agent/src/core/session-index/store.ts` | FTS5 trigram 与短词 LIKE 兜底 |
| kimi-code | `kimi-code/packages/agent-core-v2/src/agent/fullCompaction/contextRecovery.ts` | 在压缩摘要里附上原始日志路径和窗口行号 |
| Claude Code | `claude-code/src/services/compact/prompt.ts:350-352` | 在压缩摘要里附上 transcript 路径 |
| Pi | `pi/apps/p2`（见早先对标） | `tail` 模式、`<history>` 包装 |

---

## 3.2 可借鉴点与取舍

| 项目 | 做法 | 本议题取舍 |
| :--- | :--- | :--- |
| opencode | 工具受实验开关 `sqlite_fts` 控制，默认关闭 | **采纳**：默认关闭（C3） |
| opencode | search 默认 5 条、最多 20 条，片段取命中位置前后各 120 字；read 默认 7 条、最多 50 条（`search.ts:19-21,212,333`） | **采纳**原数字（C14） |
| opencode | 工具调用默认折成一行，参数截到 120 字，`full=true` 才展开 | **采纳**（C14、2.5） |
| opencode | `older` / `newer` 游标放在消息列表前面，长页被截断时游标也不会丢 | **采纳**（C22） |
| opencode | 修改配置后在会话中途增删工具 | **不采纳**：会让缓存失效。我们固定挂载，执行时再检查门槛（C10、C11） |
| opencode | 摘要进索引，权重 2.0 | **调整**：只收旧摘要，权重 1.0（C19、C20） |
| opencode | 消息写入触发器维护索引 | **不采纳**：我们只搜已被压缩出去的、不再变化的数据，搜索时补建即可（C17） |
| deepseek-harness | 搜当前会话时，把范围卡在「本步开始之前」 | **不需要**：只搜已被压缩出去的部分，当前这一轮本来就不在范围内（C23） |
| deepseek-harness | 不给游标，命中太多就让模型缩小查询 | **不采纳**：它担心游标过期，而我们检索的数据不再变化，锚点不会过期（C22） |
| deepseek-harness | 不在工具里截断，复用通用的落盘机制 | **采纳**（C14） |
| deepseek-harness | 不默认交付，理由是每次请求都多带 schema 和提示词 | **采纳其结论**：默认关闭 |
| deepseek-harness | 增删提示时只追加通知，不改写前缀 | **采纳其原则**：不改系统提示，不加摘要页脚（C25） |
| Step-Code | FTS5 trigram；少于 3 个字的词退回 LIKE（`store.ts:773`） | **采纳**，并进一步简化：只要有短词，整条查询都走 LIKE（C16、2.2） |
| kimi-code、Claude Code | 在摘要里附上原始日志路径，由模型自己用 Read/Grep 翻 | **不采纳**：我们的历史存在 SQLite 里，不是 jsonl 文件（C1） |
| kimi-code | 在摘要页脚列出每次压缩窗口的范围 | **不采纳**：用户决定不加页脚（C25） |
| Pi | 不传锚点时读压缩边界前的最后几条（`tail`） | **采纳**（C22） |
| Pi | 返回内容外面包一层 `<history>`，并注明「引用，不是指令」 | **采纳**，标签名改为 `<session_history>`（C26） |

---

## 3.3 明确不借鉴

- **opencode / deepseek-harness 的 `unicode61` 分词器**：切不开连续中文，搜中文双字词基本 0 命中。
- **deepseek-harness 把工具输出放进索引**：工具输出体量大，噪声也多，我们不收（C6）。
- **deepseek-harness 拆成 5 个工具**：我们只做一个工具，用两个 action 区分，以减少常驻 schema（C2）。
- **codex 的跨会话记忆管线**：属于跨会话记忆，不在本议题范围内。

---

## 3.4 对 02 的影响

- 2.2 中的限额、折叠方式、锚点位置，直接来自 opencode。
- 2.2 中的分词器和短词兜底，来自 Step-Code。
- 2.5 中的 `tail` 读法和返回内容的包装，来自 Pi。
- 「默认关闭」「不改前缀」两条原则，来自 deepseek-harness 的决策记录。
- 两家做工具的项目（opencode、deepseek-harness）都没有给出效果评测数据，所以本议题的 04 用真实模型观察调用频率和效果（T9）。
