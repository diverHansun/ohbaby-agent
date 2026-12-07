# 方向讨论与初步记录：长会话记忆增强与会话内回忆

> 2026-12-05 初稿，2026-12-06 首次更新，**2026-12-07 依据 Codex GPT-6.2-Astra High 深度源码调研与用户最终拍板定调**，当前代码基线 `main@946e5adb`。
> 同类项目逐项源码证据见 [reference-projects.md](./reference-projects.md)。
> 路径除注明外，均相对 `packages/ohbaby-agent/src/`；以 `docs/`、`packages/` 开头的路径相对仓库根目录。

---

## 1. 议题定位与两批次边界（2026-12-07 已定案）

经过对 9 个参考 harness 的深度源码核查、`ohbaby-agent` 两份 checkout 对照及与用户多轮讨论，本议题明确拆为**先后两个独立实施批次**，不堆在一起施工：

1. **第一批次（本批立即推进 · 三点优化，`improve-1` ~ `improve-3`）**：
   - 落在 [docs/problem-lists/2026-12-05-session-memory-and-recall/README.md](./README.md) 下的 `improve-1/`、`improve-2/`、`improve-3/` 三套完整规划文档，及对应受影响模块的模块级 `improve-N/` 文档；
   - 经 **Opus-5-5 High** 与 **Codex GPT-6.2-Astra High** 双模型联合评审规划文档并修订通过后，在总开发分支 `Hansunmac26/session-memory-improve` 上按 `improve-1 → improve-2 → improve-3` 各自开子分支实施、每轮完交 Codex GPT-6.2-Astra High 独立测试后合并回开发总分支；
   - `improve-3` 合入后执行全量测试、内置浏览器 E2E 与 `tests/models-4-tests.md` 真实端点端到端压测（重点核查内部消息结构、压缩前后与跨多轮 turn/compact 记忆及指令遵循），终审通过后合并回 `main`。
2. **第二批次（后续独立开题 · 核心新增：会话内回忆）**：
   - 后端先行（`history_search` + `history_read` + SQLite FTS5 + 持久 `history_position`），前端 Web/TUI 暂缓；
   - Codex GPT-6.2-Astra 已完成 A1–A6 后端初审并归档于下方 §3；因核心部分仍需进一步调研，**不在本批次实施**，后续单独使用 `plan-module-design` + `plan-code-improvement` 深度讨论并立项。
3. **独立后续议题**：`/rewind files`（文件回滚），排在记忆升级之后独立开题，与 `<modified-files>` 压缩清单彻底解耦。

---

## 2. 已确认决定汇总（D1–D9）

| 编号 | 归属 | 已确认结论 |
| :--- | :--- | :--- |
| **D1** | `improve-2`（优化 1） | `<read-files>` 只采纳结构化读工具与 `bash-read.ts` 的 `simpleReadPath()` 精准只读命中（写内部 `metadata.observedReadPath`）；绝不做通用 `bash` 字符串解析。 |
| **D2** | `improve-2`（优化 1） | `<modified-files>` 与 `/rewind files` 彻底解耦；条数与字节双限为 **每类最近 50 条 + 8 KiB 总上限**，老会话无 `metadata.fileOps` 时只回填仍可见原始成功 tool parts，绝不解析摘要正文 XML。 |
| **D3** | `improve-1`（优化 2） | `tool-results/` 免审批采用 **owner 级共享**（主/子/side chat 同源只读，fork 新 owner 不继承），经 `tool-admission.ts` WeakMap（避免双层包裹 `execute`）严格绑定 5 个内建只读实现对象并同源取唯一路径字段（缺省 `"."` 不豁免），目录型工具命中目标或其子路径 `deny` 直接拒绝（不回落审批），同步 `resolvePath` 用 `fs.realpathSync` 闭环、`read`/`view_image` 加 `O_NOFOLLOW` + `(dev, ino)` 句柄绑定；双层 `spillExempt` + 历史 `endsWith` 兼容的结构化回执（放大器 1）一并落地。 |
| **D4** | `improve-3`（优化 3） | `session-scratch` 沿用共享目录与右侧 Files 面板直觉，由宿主从真实 `instance.turn` 完整穿透 12 个文件在首轮模型请求前提供确定性前缀 `handoffs/<safeExecId>/` + 协作约定（`generic` 验并行写、`explore` 验只读）；抽出 `latestActiveCompactionId`（不动 `todo.ts`）与 `app_state` 三态空采样凭据（透传 `signal`、按实际可见投影核验锚点、删会话树清理全部 session 键），每代压缩首轮最多发 1 次有界 manifest（`fs.opendir()` 共享 ≤128 项 & P95 ≤50ms、wire ≤2 KiB、缺省或无 workspace 保守仅查 `handoffs/`），并纳入**放大器 3（`active-work`：`listActiveByRequester` 双存储 + `registry.list(includeFinished: false)` 与 `pendingStartCount`，严禁 `listUnsettled`）**。 |
| **D5** | 流程与文档 | 采用**方案 C 显式预拆三轮**（`improve-1` ~ `improve-3`），每套 `02` 写入 `2.9 关键改动清单`（承重路径 + 符号 + 行号快照），并同步为受影响模块（`sandbox`、`tool-scheduler`、`session-storage`、`context`）补齐精简双向链接的模块级 `improve-N/` 文档；规划文档先过 **Opus-5-5 High + Codex GPT-6.2-Astra High** 双模型评审再实施。 |
| **D6** | 后续核心回忆（A3） | 确认采用轻量持久序号表 `history_position(message_id, session_id, scope_key, seq)`，消息创建时递增分配、`/rewind` 不重排、fork 重建，使 `#seq` 可写入白板并在重启/重建索引后精确读回。 |
| **D7** | 后续核心回忆（A4/A5） | 首版屏蔽无法证明完整来源集合的子代理摘要（原始子消息逐条核验后仍可回忆）；单条消息全部工具摘录合计 ≤4 KiB（error 优先栈帧+头尾），成功 `read`/`grep` 只索路径/查询/回执，全文走 `tool-results/` `grep`/`read`。 |
| **D8** | 后续核心回忆（范围） | 会话内回忆先只做后端（Web/TUI 暂缓），因仍需进一步调研，不在本批次实施；后续另走 `plan-module-design` + `plan-code-improvement` 单独讨论定稿。 |
| **D9** | 测试与合并门禁 | 每个 `improve` 自建子分支，完成后交 Codex GPT-6.2-Astra High 在根目录通过 `pnpm exec vitest run <repo-relative-path>`（核对非零套件与用例数）独立测试并合并回开发总分支；`improve-3` 合入后执行全量测试 + 内置浏览器 E2E + 从主 checkout / 外部配置路径读取 `tests/models-4-tests.md`（被 `.gitignore:37` 忽略）的真实模型端到端测试（核查上下文内部消息结构与跨多轮 turn/compact 记忆及指令遵循），Opus-5-5 High 终审确认后合并回 `main`。 |

---

## 3. Codex GPT-6.2-Astra High 对核心回忆 A1–A6 的初审归档（留供下一批次立项参考）

> 本节仅作为后续独立批次启动 `plan-module-design` 的技术基线存档，不触发本批次代码实施。

- **A1（派生 FTS5 与同步）**：独立派生 FTS5 表 `history_fts(user_text, assistant_text, summary, tool_meta, tool_excerpt, aliases)` + `history_doc` + `history_dirty` + `history_index_state`（版本号放本模块表，不抢主库 `PRAGMA user_version`）；终态同事务标脏，首查/压缩成功后锁外提取 + 分批短写事务（50 条/1 MiB 起），流式 delta 期间 0 次 FTS 写入，不阻塞全局 `write-budget`。
- **A2（中英 + 代码混合检索）**：本机 `Node v24.20.0 / SQLite 3.53.4` 实测 `unicode61` 搜中文双字词与驼峰子词均 0 命中，加空格后 FTS 原生 `snippet()` 会输出空格破相。裁决：CJK 逐码点加空格短语匹配 + 低权 `aliases` 放驼峰/下划线/路径段拆分 + **所有展示片段一律回原文截取**；查询严格转义，仅对未加引号多词做 `AND → OR` 降级并明示 `partial`。
- **A3（窗口世代与永久序号）**：`Wᵢ` 定义为消息首次完整退出有效上下文的那一代压缩（20K 保留尾归 `current` 不重复归属）；原 compaction 事务补写 `firstKeptMessageId` 与退休 part 的 `compactedBy`；结合 D6 持久 `history_position` 分配稳定 `#seq`。
- **A4（Tool 权重与截断）**：BM25 初值 `user 8 / assistant 4 / summary 3 / tool_meta 2 / aliases 1 / tool_excerpt 0.5`；单条消息工具摘录合计 ≤4 KiB（error 优先栈帧+头尾；成功 `read/grep` 只索路径/查询/回执）。
- **A5（`/rewind` 与子代理隔离）**：统一回表 SQL 可见性谓词贯穿 `search`/`read`/`around`/`before`/`after`/`tail`/窗口地图/游标；主查主、子查本 scope 且唯一归属未撤销 `subagent_execution`；首版屏蔽无完整来源证明的子摘要（已通过内存 SQLite 7 组用例验证）。
- **A6（工具注册与前缀缓存）**：`history_search` + `history_read` 常驻 `tools/builtin.ts` 固定位置与固定 schema 键序，仅在压缩摘要页脚附使用指引，确保结构前缀 100% 稳定。
- **下一批次仍需深聊的 6 个产品/工程问题**：① 过滤参数极简度与模型触发纪律；② 窗口地图是否附时间戳/一句话主题；③ “新决定覆盖旧决定”采用轻量警告还是自动附后续 `user` 修订锚点；④ CJK unigram 短语 vs bigram 实测 A/B 及纯符号/行号原文二次精验；⑤ 是否在表键上为主代理未来单向按 `executionId` 回查子代理留兼容位；⑥ 压缩后异步预热 + 归档会话 FTS 空间回收策略。

---

## 4. 本批次（`improve-1` ~ `improve-3`）高标准量化验收总览

| 轮次 | 核心验收指标 | 一票否决红线 |
| :--- | :--- | :--- |
| **`improve-1`** | 100 次本 owner 合法只读回查：新增 `external_directory_read` **0 次**，可读片段正确 **100%**；连续 100 次大输出检索二次文本 spill **0 个** | 兄弟 owner / fork / symlink / 同前缀 / `subagents/` / 写 / `bash` / MCP / 显式 `deny` 放行 **0 次**；突破 64 KiB 模型上限 **0 次** |
| **`improve-2`** | 5 次 & 10 次压缩 + 重启后预算内（每类 ≤50 条、总计 ≤8 KiB）路径确定性召回 **100%**、读写分类 **100%** | 失败 / `dry_run` / 读写重复 / 伪 XML 标签混入 **0 条**；`observedReadPath` 泄漏至模型 wire **0 次** |
| **`improve-3`** | 4 并行执行（含同名子代理 + 重试/重启）× 5 次压缩后定向找到交接物 **≥99%**；万文件/无 workspace 扫描 **P95 ≤50ms**（≤128 项）；存在未完成后台任务时压缩后准确恢复指针 | 并行写互相覆盖 **0 次**；普通轮次多发 manifest **0 次**；每代至多 1 条且 ≤2 KiB、空目录/全空闲 **0 字节**；结构前缀缓存破坏 **0 次** |
| **整批合流 E2E** | 全量单测/集成全绿 + 内置浏览器 E2E 通过 + `tests/models-4-tests.md` 真实端点多轮 turn/compact 实测上下文内部消息结构清晰、记忆与指令遵循显著提升 | 任何回归测试失败、前缀缓存结构漂移或未闭环的 P0/P1 缺陷 |
