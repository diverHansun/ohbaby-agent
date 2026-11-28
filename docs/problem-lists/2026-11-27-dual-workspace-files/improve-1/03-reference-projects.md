# 3. 参考项目调研与借鉴

本调研对照 `/Users/hansun025/Projects/code-cli/` 下 7 个同类项目（`ZCode`、`deepseek-harness (dsh)`、`kimi-code`、`claude-code`、`codex`、`opencode`、`Step-Code`）以及用户提供的 Codex App 与 Claude Desktop App 交互参考，用于校验 [02 优化方案](02-optimization-plan-and-change-scope.md) 的架构与提示词决策。

## 3.1 核心维度横向对比

| 项目 | 无工作区会话与文件隔离 | 会话试验区 / 提示词分工 | 本地文件树实时监听 | 文件树操作边界与 UI 布局 |
|---|---|---|---|---|
| **ZCode** | 允许无项目会话；早期共用 `~/.zcode/workspace/default`，**已演进为每会话独立目录**（`draft-<uuid>` / `<ts>-<uuid>`） | 无通用试验区；`core/src/subagent/system-prompt.ts:10-13` 明文禁止子代理写 `.md` 总结报告并解释原因（主代理读文本回复），允许工具输入文件，要求绝对路径 | Node 原生 `fs.watch(dir, { recursive: false })`，只监听根与展开目录 + inode 校验 + 150 ms / 1000 ms 防抖 | 纯只读（Open / Reveal / Copy Path / Add to Chat），无删除/重命名；树与预览分栏，无双区切换 |
| **deepseek-harness (`dsh`)** | 首次使用建一个共享 `default-workspace`，无每会话隔离 | 无通用试验区（依赖 OS `/tmp`）；`office-kit` 等产物严禁写进用户工作区 | `chokidar` `depth: 0` 按展开目录监听，配合内存 `dirty` 合并，不递归全盘 | 纯只读右侧栏单工作区文件树，无删除/重命名，无会话区切换 |
| **kimi-code** | 不允许无工作区会话（必须传 `workspace_id` 或 `cwd`） | 无通用试验区；`agentProfileCatalog/delivering-work.md:3-9` 要求跑完测试/构建后仅删除自己产生的无关日志与临时文件、绝不碰非自己创建的文件，不写未经要求的文档 | 仅对配置/skills 用混合 watcher；UI 文件树无实时监听（依赖展开加载与手动刷新） | 纯只读，右键含 Open With / Add to Chat / Reveal / Copy Path；支持多根目录切换，不看 sessions |
| **claude-code** | 按启动 `cwd` 工作，另提供 per-session scratchpad 目录 | `src/constants/prompts.ts:765-787` 明确要求用会话 scratchpad 代替 `/tmp` 存放临时脚本、中间数据与不属于项目的文件（但把动态路径拼进了静态提示词，且免权限确认） | CLI/桌面按需工具读取 | CLI 为主，无右侧双区文件树 |
| **codex** | 支持 projectless `cwd`，`codex-rs` 尚未做每会话目录隔离 | 面向单 `cwd`，由沙箱隔离 | Rust `notify` 封装，`fs/watch` RPC 强制 `recursive: false` + 200 ms 去重防抖 + 断线自动释放 | Codex App 右侧栏 Tab 内为“左预览 + 右文件树”并带折叠树图标；后端仅 `fs/remove`，UI 无删除/重命名 |
| **opencode** | 无“无目录”概念，默认 `process.cwd()` | 无独立会话试验区 | 打开的文件注册非递归 `fs.watch`，事件经 SSE 推送，前端忽略 `.git/` 并重拉父目录 | 纯只读浏览与读取，无删除/重命名 |
| **Step-Code** | 纯 CLI，始终绑定 `--cwd` 或 `process.cwd()` | 无通用试验区；仅图片等二进制产物提示落盘传路径 | 不适用（纯 TUI） | 不适用（纯 TUI） |

## 3.2 采纳与吸收的设计

1. **无工作区必须按会话隔离（取 ZCode 的演进方向，适配 ohbaby 单守护进程架构）**
   - ZCode 从共享 `default/` 迁移到每会话独立目录，印证了共享默认目录在实际使用中必然导致文件串门与清理困难。
   - 区别在于：`ohbaby-agent` 采用全局单 Daemon + `InstanceStore`（按目录常驻 MCP 与 EventBus），因此不能直接把数据库 `workingDirectory` 改成每会话目录，而是拆出“路由身份保持 `default`、执行目录推导至 `sessions/<ownerId>/scratch/`”，同时拿到 ZCode 的隔离效果与 `ohbaby` 的零实例爆炸优势。
2. **非递归按展开目录监听是全行业共识（ZCode + dsh + codex + opencode）**
   - 所有实现了 UI 文件树实时刷新的项目都刻意避开全盘递归监听，统一只盯“根目录 + 已展开目录”，且在服务端做防抖合并、客户端断线自动清理。
   - 本项目直接采用 Node 原生 `fs.watch(dir, { recursive: false })`（同 ZCode、opencode），零新增依赖，并采纳 Pi 评审建议“预览文件改监听其父目录”以规避原子覆盖写导致的监听失效。
3. **文件树坚持只读 + 外部打开 + 引用入上下文（全 5 个项目 + Claude App 截图）**
   - 5 个参考项目的 UI 文件树均不做删除/重命名，把破坏性文件管理交给系统文件管理器或专业编辑器（VS Code / Cursor），只保留查看、复制、外部打开和 `Attach as context` 等高频低风险动作。
4. **双栏布局与双区切换（Codex App + Claude Desktop App 截图）**
   - `Files` Tab 内左预览、右 VSCode/Cursor 风格文件树，配合顶部简洁 `[ Workspace | Session ]` 切换开关，既符合用户熟悉的桌面端心智，又能让 `ohbaby-agent` 独有的 `Workspace` + `Session (scratch/)` 双空间优势直观可见。
5. **双区卫生、替代 `/tmp` 与反过度落盘提示词（claude-code + ZCode + kimi-code）**
   - 借鉴 `claude-code` 明确用 `scratch` 代替 `/tmp`（在 `ohbaby-agent` 还可避免非受信根目录的权限弹窗）；
   - 借鉴 `ZCode` 讲明“主代理读文本回复而非报告文件”以阻止子代理乱写 `.md` 总结，并放行工具输入文件、要求绝对路径；
   - 借鉴 `kimi-code` 允许在工具链迫使工作区产生临时文件/日志时只删自己创建的文件、绝不碰原有文件。

## 3.3 明确不采纳的做法

- **不采纳 `claude-code` / `kimi-code` 将动态路径直接拼入静态系统提示词**：会破坏多轮对话的 Prompt Cache 前缀命中率；`ohbaby-agent` 坚持静态规则放 `base.md`、动态路径只放 `<system-reminder>` 的 `environment` 快照，且不放开只读角色或 `plan mode` 对 `scratch/` 的实施写入。
- **不采纳 `kimi-code` 的“禁止无工作区会话”**：`ohbaby-agent` 明确支持直接开聊再按需绑定工作区的轻量体验。
- **不采纳全盘递归 `chokidar` / `@parcel/watcher`**：既引入原生或重型依赖，又容易在大型仓库和 Linux `inotify` 上踩性能与上限坑。
- **不采纳 `kimi-code` Tower 模式的仓库内 `.tower/` 协议目录**：`ohbaby-agent` 已有独立的 `~/.ohbaby/sessions/<ownerId>/scratch/`，不需要污染用户的项目目录或 `.git/info/exclude`。
