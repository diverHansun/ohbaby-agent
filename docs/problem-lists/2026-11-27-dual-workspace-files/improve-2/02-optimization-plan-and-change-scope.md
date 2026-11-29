# 2. 优化方案与改动面（improve-2）

> 决策依据见 [00](00-discussion.md)，现状与源码核实见 [01](01-problem-analysis-and-current-state.md)，测试与验收见 [04](04-test-and-acceptance.md)。

## 2.1 方案总览

只重写主代理和子代理提示词中的 `# Workspace and session scratch` 一节（并顺手调整主代理 `## Images` 中的路径顺序），把「两区分工 + 禁用 `/tmp`」改成按角色分工的轻量规范：

```text
Workspace（正式项目 / 明确落盘） ← 属于当前项目的代码、测试、文档，或用户明确要求新建的项目 / 文件夹
scratch/（实验记录本 / 暂存区） ← 有过程或结果价值的文件，以及独立素材、回答附件、简单交付物；不触发额外工作区外审批，各自保持整洁
系统 /tmp（草稿纸）            ← 一次性、可重新生成的碎输出（优先不落盘留 stdout），系统清理，访问可能触发审批
```

同时补上几条实用约定：明确何时才落工作区与何时默认先放 `scratch/`、准确说明 `scratch/` 的信任级别、主代理在任务快完成时轻量自查自己的 `scratch/` 文件（不删用户要的文件或回答附件）、子代理在交回结果前自己清理前缀下的碎文件。所有措辞坚持「保持整洁的设计哲学与规范」，避免死板和过度强制，也不改权限、沙箱、reminder 或前端代码。

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 规范放哪 | 只放两份静态系统提示词的同名小节（`## Images` 仅调两个词序） | 固定规范应有单一事实来源，且保持 Prompt Cache 前缀稳定 | 定期 `<system-reminder>`；写进工具描述 | 依赖模型遵循提示词，无硬拦截 |
| 正式项目 vs 简单交付物 / 回答附件的落点 | 只有属于当前项目的文件，或用户明确要求建新项目 / 文件夹、指定存工作区时才写工作区；独立素材、回答附件和简单交付物默认先放 `scratch/` | 避免把下载的图片 / 临时素材塞进已有仓库，或在 `~/Projects` 这类容器目录里擅自新建子文件夹；用户随时能把 `scratch/` 里的文件移去工作区 | 泛写 `user-requested docs or files` 一律放工作区 | 用户如果真想把简单产出存到工作区，需要点明或在之后让 agent 移过去 |
| 分工结构的写法 | 用 `Where files belong` 开放式结构，不把区域数写死成「三个」 | 以后加入 `uploads/` 只需追加一条说明，不用改已有句子 | 写死 `Three places, three jobs` | 无 |
| 碎输出优先不落盘 | 不需要再看的输出优先留在命令的标准输出里，确实需要文件时才放 `/tmp` | 默认模式下访问 `/tmp` 和 `rm` 都会弹审批，少建文件就少弹窗 | 只说「放 `/tmp`」 | 无 |
| `/tmp` 的定位 | 允许放一次性碎输出，如实说明访问可能触发审批，不想打断用户就改放 `scratch/` | 符合真实沙箱预检行为，又保留系统自动清理 `/tmp` 的好处 | 一刀切禁用 `/tmp`；把 `/tmp` 加进可信根 | `default` 模式下写 `/tmp` 仍可能弹审批 |
| `scratch/` 审批说明 | 写明「与工作区同等受信任，读写不触发额外的工作区外审批」 | 与 `scheduler.ts` 和 `evaluator.ts` 行为完全一致，不误导成免除一切审批 | 写成「完全免权限弹窗」 | 无 |
| 收尾整理的尺度和方式 | 任务快完成时轻量自查（非每轮 turn），不搞死板仪式，不硬规定合并成一条 `rm`；明确排除用户文件、放在 `scratch/` 的交付物 / 回答附件与无工作区交付物 | 贴合实际使用体验，避免机械打断用户或刚把附件放进 `scratch/` 又顺手删掉 | 每轮强制检查；强制要求合并单条 `rm` | 依赖 agent 合理判断「快完成」和「无用杂物」 |
| 主子代理清理分工 | 谁产生谁清理：子代理交回前自清自己前缀下的碎文件，主代理任务快完成时自查自己建的文件，并可清理自己已用完、不再需要的交接文件 | 责任边界清楚，子代理不把垃圾甩给主代理；交接文件有人收尾，不会一直留着 | 全部交给主代理清理；子代理清理共享区 | `default` 模式下子代理执行 `rm` 可能触发一次普通 Bash 审批 |

## 2.3 分阶段实施

本轮只有一个 Stage。

### Stage 1：重写提示词小节并同步资产与测试

**目标**：按 §2.5 更新两份静态提示词，重新生成 `templates.generated.ts`，并补齐规则断言。

**改动文件**：

1. `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`
2. `packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md`
3. `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`（运行 `pnpm --filter ohbaby-agent run prompt:generate` 生成，不手改）
4. `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`

**完成定义（DoD）**：

- 两份提示词中不再出现 `instead of /tmp`。
- §2.5.3 列出的关键短语全部通过断言，且子代理现有 L104 断言保持通过。
- `pnpm --filter ohbaby-agent run prompt:check` 和提示词单元测试全部通过。
- 审批措辞与 [01 §1.4](01-problem-analysis-and-current-state.md) 源码核实结果一致。

## 2.4 按包 / 目录的改动面

| 包 / 目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent/src/core/system-prompt/prompts/` | — | `primary/base.md`、`subagents/base.md`、`templates.generated.ts` | — | 重写 `# Workspace and session scratch` 一节，并微调 `primary/base.md` 的 `## Images` 路径顺序 |
| `packages/ohbaby-agent/src/core/system-prompt/__tests__/` | — | `prompt-assets.unit.test.ts` | — | 更新规则断言与 `## Images` 断言，保留旧断言 |

## 2.5 目标提示词文本

### 2.5.1 主代理（`primary/base.md`）

`## Images` 第一条将目标路径顺序调整为 `in session scratch or the workspace`，与「下载图片默认先放 scratch」一致。

`# Workspace and session scratch` 全文：

```markdown
# Workspace and session scratch
- **Where files belong**: treat these spaces by role to keep things clean and predictable. Write to the **workspace** only when a file belongs to the current project or the user explicitly asks to create a new project/folder or save files there. For standalone outputs, downloaded assets or attachments for your answer, or lightweight deliverables when the user hasn't asked to build a project in the workspace, start in **session scratch** — the user can always move them into the workspace later. For working files, ask whether anyone (the user, you, or a subagent) will want to look at it again: if yes, put it in session scratch; if not, prefer not creating a file at all (keep throwaway output in the command's stdout, e.g. pipe to `tail` or `grep`), and use `/tmp` only when a file is really needed.
- **Workspace** (the current working directory when working in a project) is for project deliverables and explicitly requested workspace files or new project folders: code changes, project tests, and project docs. Do not put standalone assets, answer attachments, throwaway scripts, debug logs, or unsolicited summary `.md` files into the workspace, or create folders there to hold them (especially when it is a container folder holding multiple projects). If a project tool requires a temporary file in the workspace, or your runs create unneeded logs/output, delete only the files you created before finishing; never delete files you did not create.
- **Session scratch** (from the environment reminder) is this session's lab notebook and staging area: reproduction scripts, experiments, investigation notes, larger or non-text handoff artifacts, as well as downloaded assets, answer attachments, and lightweight deliverables that do not belong in the workspace. Scratch is trusted like the workspace, so reading and writing there does not trigger an extra outside-workspace approval. Refer to scratch files by absolute path. When the environment reminder says session scratch is the current working directory (no workspace bound), treat that single directory as the session workspace and give user-requested files clear names.
- **System `/tmp`** is a scratch pad for one-off command output and intermediate data that can be regenerated and left for the OS to clean up. It is outside the trusted roots, so accessing it may trigger an approval prompt; if you would rather avoid interrupting the user, use scratch instead and clean it up later.
- **Write only when needed**: return short conclusions directly in your reply — do not write report or summary files unconditionally. Save to scratch only when the task needs a persisted artifact or the user asks for a file.
- **Keep scratch tidy**: when wrapping up a task (not after every turn) in which you wrote to session scratch, do a quick self-check of the files you created inside scratch. Keep scripts that reproduce a result, notes that record conclusions, and files or attachments saved there for the user; clean up throwaway outputs that can be regenerated, failed attempts, and duplicates. Treat this as lightweight housekeeping rather than a rigid ceremony — never delete user-provided files, user-requested deliverables or answer attachments saved in scratch (including when no workspace is bound), files the user mentioned, handoff files still in use, or files from earlier tasks, and if unsure, keep it. Tidying means clearing clutter, not writing a new summary file.
- **Shared scratch and boundaries**: you and your subagents share session scratch. Assign distinct filename prefixes or subdirectories for parallel writing tasks, and preserve other agents' files. Subagents clean up their own throwaway files before returning, while you handle a final self-check of your own scratch files as the task finishes; you may also clean up subagent handoff files you have finished using and no longer need. Current mode and role restrictions still apply — in plan mode you may write planning documents or analysis notes, but do not use scratch to execute implementation steps or write implementation code; never assign writes to read-only agents.
- **Unavailable scratch**: if session scratch is `unavailable` or omitted, do not guess a path or silently put temporary files in the workspace. Continue without saving, or explain when saving is required.
```

### 2.5.2 子代理（`subagents/base.md`）

```markdown
# Workspace and session scratch
- **Where files belong**: put assigned project deliverables in the workspace; put working scripts, notes, handoffs, and standalone or non-project files worth keeping in session scratch; keep one-off throwaway output in the command's stdout rather than a file when you can, using system `/tmp` only when a file is really needed.
- **Workspace** is for assigned project deliverables only. Do not leave standalone assets, throwaway scripts, logs, or unsolicited report files there, or create folders to hold them; delete any temporary files your runs created in the workspace before finishing, and never delete files you did not create.
- **Session scratch** (from the environment reminder) is this session's lab notebook and staging area for experimental scripts, investigation drafts, and handoff artifacts, as well as standalone outputs that do not belong in the workspace. Scratch is trusted like the workspace, so reading and writing there does not trigger an extra outside-workspace approval. Refer to it by absolute path. When the reminder says session scratch is the current working directory, treat that single directory as your working area.
- **System `/tmp`** is a scratch pad for one-off command output you will not hand back. It is outside the trusted roots, so accessing it may trigger an approval prompt; if you would rather avoid interrupting the user, use your scratch prefix instead and clean it up before returning.
- **Shared scratch and boundaries**: scratch is shared with the primary agent and other subagents. Save a file only when the task needs it; use your assigned filename prefix/subdirectory (or a distinct task-specific name) and preserve other agents' files. Before returning, clean up your own throwaway files under your prefix or subdirectory rather than leaving them for the primary agent — keep anything the primary agent needs, never touch user-provided files or files you did not create, and if unsure, keep it. Read-only tasks must not write anywhere, including scratch.
- **Unavailable scratch**: if scratch is missing or `unavailable`, do not guess a path or fall back to the workspace; return what you can in text and note anything that could not be saved.
```

### 2.5.3 测试要锁定的关键短语

- 两份提示词都包含：`Where files belong`、`does not trigger an extra outside-workspace approval`、`outside the trusted roots, so accessing it may trigger an approval prompt`
- 两份提示词都不包含：``instead of `/tmp` ``
- 主代理包含：`Keep scratch tidy`、`lightweight housekeeping rather than a rigid ceremony`、`user-requested deliverables or answer attachments saved in scratch (including when no workspace is bound)`、`if unsure, keep it`、`Subagents clean up their own throwaway files before returning`、`Write to the **workspace** only when a file belongs to the current project or the user explicitly asks to create a new project/folder or save files there`、`start in **session scratch**`、`especially when it is a container folder holding multiple projects`、`prefer not creating a file at all`、`files the user mentioned`、`subagent handoff files you have finished using and no longer need`（同时 `## Images` 断言更新为 `in session scratch or the workspace`）
- 主代理不包含：`files mentioned in the conversation`
- 子代理包含：`Do not leave standalone assets, throwaway scripts, logs, or unsolicited report files there, or create folders to hold them`、`Before returning, clean up your own throwaway files under your prefix or subdirectory`、`keep one-off throwaway output in the command's stdout rather than a file`（同时保留 L104 现有断言）

## 2.6 协议、迁移与兼容

- 无协议、数据结构或配置变更，无需迁移。
- **Prompt Cache**：静态提示词变化只会在已有会话的下一次请求失效一次前缀缓存，之后继续保持稳定。文本中不包含动态变量。
- **后续 Web 上传**（[00 §0.7](00-discussion.md)）：采用 `Where files belong` 开放式结构，且整理规则明确只针对 agent 自己在 `scratch/` 内建的文件、不动用户提供的文件；后续加 `uploads/` 只需追加一条说明。

## 2.7 风险与回滚

| 风险 | 表现 | 应对 |
|---|---|---|
| 误删有用文件或交付物 | 收尾时删掉用户文件、无工作区交付物或仍在用的交接文件 | 明确列出不得删除的五类文件并写明「拿不准就保留」；用 [04](04-test-and-acceptance.md) 场景验证 |
| 把收尾自查做成每轮打卡 | 每轮 turn 都跑一遍清理，浪费调用或打断用户 | 写明 `not after every turn` 且定位为轻量整理而非死板仪式 |
| `default` 模式下写 `/tmp` 或 `rm` 弹审批 | 用户偶发看到审批弹窗 | 如实说明 `/tmp` 需审批时可改用 `scratch/`；整理只清明显杂物，不频繁调用 `rm`；后续如体验确实受影响再另开权限议题 |
| 提示词变长 | 静态前缀略增 | 整体紧凑控制在小节内，新增 token 很少，可接受 |

**回滚**：还原两份 `.md` 和测试文件，重新运行 `pnpm --filter ohbaby-agent run prompt:generate`。

## 2.8 与 00 的边界对齐

| 00 决策 | 本文落点 |
|---|---|
| E1 按角色分工、开放式结构 | §2.5.1 / §2.5.2 中 `Where files belong` 与各区条目 |
| E2 不再禁用 `/tmp`、不建 `scratch/tmp/` | §2.2、§2.5 中 `System /tmp` 条 |
| E3 准确说明 `scratch/` 信任级别 | §2.5 中 `Session scratch` 条 |
| E4 任务快完成时轻量整理、防误删底线 | §2.5.1 中 `Keep scratch tidy` 条 |
| E5 谁产生谁清理，主代理可清理用完的交接文件 | §2.5.1、§2.5.2 中 `Shared scratch and boundaries` 条 |
| E6 不加定期 reminder、不改 `environment.ts` | §2.2 第一行、§2.9 |
| §0.7 后续上传兼容 | §2.6 |

## 2.9 不在本轮

1. 任何权限、沙箱或 `rm` / `/tmp` 白名单代码改动。
2. 定期或按事件触发的 `<system-reminder>`。
3. 为 Bash 设置 `TMPDIR` 指向会话目录。
4. Web 端图片 / 文件上传及 `uploads/` 目录（另开议题）。
5. 子代理并行写代码的分支或 worktree 隔离。

## 2.10 关键改动清单

> 行号为规划基线快照（`ac5a7436`），定位以符号 / 小节为准。本表不是进度表。

| ID | 类型 | 路径 | 符号 / 小节 | 行号快照 | 要改什么 | 为何承重 |
|---|---|---|---|---|---|---|
| C1 | 提示词 | `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` | `## Images`、`# Workspace and session scratch` | L52–56、L161–169 | 按 §2.5.1 重写：明确正式项目与简单交付物 / 回答附件的落点边界、开放式分工总纲、`Session scratch` 准确信任说明、`System /tmp` 条、`Keep scratch tidy` 轻量整理与底线、`Shared scratch` 主子代理分工，并微调 `## Images` 路径顺序 | 主代理文件系统规范的唯一来源 |
| C2 | 提示词 | `packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md` | `# Workspace and session scratch` | L35–41 | 按 §2.5.2 重写：补分工总纲、禁止为杂物在工作区建目录、准确信任说明、`/tmp` 条、交回前自己清理碎文件 | 子代理文件系统规范的唯一来源 |
| C3 | 测试 | `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts` | 提示词规则断言 | L180–254 附近 | 按 §2.5.3 更新包含 / 不包含断言及 `## Images` 断言，保留 L104 原断言 | 防止后续改提示词时把核心规则改丢 |

### 连带影响面

- `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`：由 `prompt:generate` 重新生成。
- `primary/base.md` L82（`spawn` 派单中的 scratch 前缀约定）：保持不变，与 C1、C2 的前缀规则一致。
