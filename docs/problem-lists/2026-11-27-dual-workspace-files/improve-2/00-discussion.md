# 0. 讨论记录与已确认要点（improve-2：文件系统分工与 scratch 整理规范）

> 2026-11-29 讨论定稿。本轮在 [improve-1 D5](../improve-1/00-discussion.md) 的基础上，细化 agent 在用户工作区、系统 `/tmp` 和会话 `scratch/` 之间的分工，并**部分修订** D5 中「用 `scratch/` 代替 `/tmp`」的说法。本轮严格只改提示词，不碰权限、沙箱或运行时代码。

## 0.1 讨论起点

improve-1 已经在系统提示词（`primary/base.md`、`subagents/base.md` 的 `# Workspace and session scratch`）和 environment reminder 里说明了双区基础规则。本轮讨论重点解决四个问题：

1. 要不要用定期 `<system-reminder>` 反复提醒 agent 区分工作区和临时区？
2. 系统 `/tmp` 要不要一刀切禁掉？
3. `scratch/` 里的文件什么时候整理、由谁整理、尺度应该多松或多严？
4. 现有权限和沙箱机制下，提示词里关于审批的说法怎样写才不误导模型？

## 0.2 已核实的现状

| 事实 | 源码依据 |
|---|---|
| 写 `scratch/` 与写工作区同属一档可信根，不会触发额外的「工作区外访问」审批；但在 `default` 权限级别下，`write` / `edit` 仍走普通写入确认 | `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`（`isWriteTrustedRootKind()`）、`src/sandbox/trusted-roots.ts`（`isShellTrustedRootKind()`）、`src/permission/evaluator.ts`（`evaluateLevelFallback()`） |
| 系统 `/tmp` 不在可信根内：`write` / `edit` 写 `/tmp` 会触发 `external_directory_write`；Bash 里出现显式 `/tmp` 路径（包括 `echo x > /tmp/a.txt` 重定向）会被 AST 抽进 `pathArgs`，触发 `external_directory_shell` | `packages/ohbaby-agent/src/shell/analysis/parser.ts`、`src/sandbox/preflight.ts`、`src/tools/bash.ts` |
| 系统没有专门的 `delete` 工具，清理 `scratch/` 文件需用 Bash 执行 `rm`；`rm` 不会触发工作区外审批，但它属于 `mutating`（`rm -rf` 为 `dangerous`），不在 `default-approval` 白名单内，`default` 模式下仍会走普通 Bash 审批 | `packages/ohbaby-agent/src/shell/command-classifier.ts`、`src/shell/analysis/default-approval.ts` |
| 上下文压缩后，environment reminder 会自动重新注入 `Session scratch directory` | `packages/ohbaby-agent/src/services/reminder/index.ts`、`src/services/reminder/environment.ts` |
| 现有提示词仍写着 `instead of /tmp`，也没有告诉 agent「写 scratch 不会触发工作区外审批」和「收尾怎么保持整洁」 | `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`、`subagents/base.md` |

## 0.3 参考项目结论

- **没有参考项目用定期 reminder 提醒文件系统分工。** 定期 reminder 只用于 todo（10 轮）和 plan mode（5 轮）这类会变化的状态。
- **claude-code** 的 scratchpad 建在系统 tmp 下（`/tmp/claude-<uid>/<cwd>/<sessionId>/scratchpad`），属于内部可写路径，提示词强调「不弹权限、可以放心用」，从不整理，靠系统回收。我们的 `scratch/` 在 `~/.ohbaby/sessions/<ownerId>/scratch/`，会长期保留并在 Files 面板展示，定位不同，不能照搬。
- **LayerFS**（[Ephemeral-AI-Lab/layerfs](https://github.com/Ephemeral-AI-Lab/layerfs)）的核心思路是「干活的地方用完就扔，留下的历史要可靠」，并区分「手写文件 / 可复现脚本」和「工具可再生成的输出」。我们借鉴这份思路，不引入它的 FUSE、SQLite 存储和分支模型。

## 0.4 已确认决策

整体基调：**这些约定是保持文件系统整洁、有条理的设计哲学和日常规范，不是死板、强制的打卡流程。**

| 编号 | 议题 | 已确认结论 |
|---|---|---|
| E1 | **按角色分工（兼容扩展）** | **Workspace = 正式项目与明确落盘的成品**：只有属于当前已有项目的文件（代码、测试、项目文档），或用户明确要求在工作区新建项目 / 文件夹、指定保存到工作区的文件，才写进工作区；绝不在工作区（尤其是 `~/Projects` 这类存放多个项目的容器目录）里擅自新建目录来放素材或附件。**`scratch/` = 实验记录本与暂存区**：放复现脚本、对比实验、调研笔记、主子代理交接产物，以及不属于当前项目的独立产出、回答用的下载素材 / 图片、用户未要求建正式项目时的简单交付物（先放这里，用户随时可以移到工作区）。**系统 `/tmp` = 草稿纸**：一次性的、可重新生成的碎输出，用完由系统清理；但能不落盘就优先留在命令的标准输出里（如接 `tail`、`grep`），确实需要文件时才放 `/tmp`，减少默认模式下访问 `/tmp` 和清理时的审批弹窗。提示词用开放式结构（`Where files belong`），不把区域数量写死成「三个」，方便以后直接追加 `uploads/`。 |
| E2 | **不再一刀切禁用 `/tmp`（修订 D5）** | 删掉提示词里「用 `scratch/` 代替 `/tmp`」的绝对说法，改成按 E1 分工。由于 `/tmp` 不在可信根内，访问它可能触发审批，因此提示词如实说明这一点：不想打断用户时，直接用 `scratch/` 并在后面清理即可。**不在 `scratch/` 下另建 `tmp/`**：它不会被系统清理，还会把杂物带进 Files 面板。 |
| E3 | **准确说明 `scratch/` 的信任级别** | 提示词说明：`scratch/` 与工作区同等受信任，读写它**不会触发额外的工作区外审批**（避免误写成「免除一切审批」，与 `default` 模式下的普通权限规则保持一致）。 |
| E4 | **任务快完成时的轻量整理** | 在**整个任务快完成**（不是每个 LLM turn 结束）准备给最终答复时，如果这次任务写过 `scratch/`，对自己建在 `scratch/` 里的文件做一次轻量自查。留下能复现结果的脚本、记录结论的笔记，以及放在 `scratch/` 里给用户看的文件或回答附件，顺手清掉可重新生成的碎输出、失败尝试和重复文件。不硬性规定必须合并成一条 `rm`，也不搞死板仪式。**安全底线**：绝不擅自删除用户提供的文件（可以原样不动）、放在 `scratch/` 里的用户要求交付物或回答附件（含无工作区、`scratch === cwd` 时）、用户提到过的文件、仍在使用的交接文件、以前任务留下的文件；拿不准就保留。整理是清杂物，不是新写一份总结文件。 |
| E5 | **谁产生、谁负责清理** | **子代理在交回结果前自己清理**自己前缀或子目录下的碎文件，不甩给主代理，同时不动别人的文件和用户提供的文件。**主代理**在任务快完成时自查自己写进 `scratch/` 的文件；子代理的交接文件在主代理用完、确认不再需要后，也可以由主代理清理。只读子代理仍然哪里都不写。 |
| E6 | **不加定期 reminder，不改 `environment.ts`** | 分工是固定规范，只写在静态系统提示词里，保持单一事实来源和 Prompt Cache 前缀稳定。压缩后 `environment.ts` 已经会自动重新注入 `Session scratch directory`。按事件触发的提醒留作后续观察，不提前设计。 |

## 0.5 改动范围

严格只改静态提示词资产和对应单元测试，不动权限、沙箱、reminder 或前端代码：

1. `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` 的 `# Workspace and session scratch`（按 E1–E5 重写，明确正式项目与简单交付物 / 回答附件的分界、轻量整理和无工作区保护），并顺手把 `## Images` 里的路径顺序调整为 `session scratch or the workspace`。
2. `packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md` 的同名小节：补齐角色分工判断法、禁止为杂物在工作区建目录、准确的审批说明，以及「交回前自己清理碎文件」。
3. 重新生成 `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`。
4. 更新 `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`，锁定核心规则短语。

## 0.6 本轮不做

1. 任何权限、沙箱或白名单代码改动（包括把 `/tmp` 或 `rm <scratch>` 加入免审批）。
2. 定期或按事件触发的 `<system-reminder>`（见 E6）。
3. 为 Bash 设置 `TMPDIR` 指向会话目录。
4. 子代理并行写代码的分支或 worktree 隔离。
5. Web 端图片 / 文件上传（见 §0.7）。

## 0.7 后续兼容：Web 端图片 / 文件上传（不在本批次）

后续会在 **Web 端**（不含 TUI）支持用户上传图片和各类文件，让有视觉能力的模型看图，并由 agent 用工具处理文件。该功能另开议题讨论和实施，本批次只守住兼容前提。

### 本批次要守住的兼容前提

1. **会话目录以后要能加 `uploads/`**：它和 `scratch/` 放在同一层（预计 `~/.ohbaby/sessions/<ownerId>/uploads/`），随会话删除。本批次的分工描述不把会话目录写死成「里面只有 scratch」。
2. **整理只碰 agent 自己写进 `scratch/` 的文件**：用户提供的文件绝不擅自删除；以后上传文件放在 `scratch/` 外面，从目录层面进一步避免误删。
3. **提示词的分工描述要能往上加**：本批次用 `Where files belong` 开放式结构列举各区，以后加上传区只需追加一条说明，不用推翻已有结构。

### 参考项目共识（供后续议题使用）

2026-11-29 对 claude-code、codex、pi、kimi-code、ZCode、deepseek-harness、opencode 的调研结论：

| 问题 | 多数项目的做法 |
|---|---|
| 上传文件存在哪 | 单独的会话级目录或内容寻址存储，不放用户工作区，也不放 agent 临时区 |
| 直接发图还是先存盘 | 先存盘，再把图片和路径一起发给模型，方便后续用命令行工具处理 |
| 模型没有视觉能力 | 仍允许上传和保存，但不发送图片，改为发送带路径的文本说明 |
| 非图片文件 | 多数只给路径和类型，由 agent 用工具读取；模型支持时才直接发送 PDF |
| `read` 工具读图片 | 对能看图的模型返回图片，对不能看图的模型拒绝或返回占位说明 |
| 上下文压缩 | 把图片替换成 `[image]` 或 `[image: path]`，保留路径方便再查 |

### 初步方向（未确认，留待后续议题逐项讨论）

1. 上传区独立于 `scratch/`，agent 对其只读；需要修改时先复制到 `scratch/`。
2. agent 按绝对路径直接读上传文件，不需要先复制；上传区加入只读可信根。
3. 消息历史只存文件引用，不存 base64；构造模型请求时再按模型能力决定发图还是发路径说明。
4. 模型配置新增输入能力字段（如 `input: ["text", "image", "pdf"]`）。
5. `read` 工具支持对有视觉能力的模型返回图片，不再一律按二进制拒绝。
