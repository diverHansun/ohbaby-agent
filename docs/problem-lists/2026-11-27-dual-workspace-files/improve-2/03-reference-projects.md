# 3. 参考项目借鉴（improve-2）

> 2026-11-29 调研 `code-cli/` 下的 claude-code、codex、pi、kimi-code、ZCode、deepseek-harness，以及外部项目 LayerFS。以下事实都来自源码阅读，未核实的部分已注明。

## 3.1 会话临时区与提示方式

| 项目 | 有没有会话专属临时区 | 怎么告诉模型 | 定期提醒 |
|---|---|---|---|
| claude-code | 有：`<tmp>/claude-<uid>/<cwd>/<sessionId>/scratchpad`，受功能开关控制 | 系统提示词 `# Scratchpad Directory`：用它代替 `/tmp`，与用户项目隔离，`can be used freely without permission prompts`（`src/constants/prompts.ts` L765–787） | 没有针对临时区的提醒；todo 每 10 轮、plan mode 每 5 轮 |
| codex | 没有；`/tmp` 和 `$TMPDIR` 默认是沙箱可写根 | 环境上下文列出可写根 | 无 |
| pi | 没有；截断的输出放在系统临时目录 | 只在 bash 工具描述中提到「完整输出存在临时文件」 | 无 |
| kimi-code | 没有通用临时区；会话目录放计划、任务和日志 | 不提 | plan mode、todo |
| ZCode | 只有 Desktop 的可视化目录 | 环境一行；子代理禁止写报告类 `.md` | mode 每 5 轮、todo |
| deepseek-harness | 没有；`/tmp` 和系统临时目录可写 | 一句「部分平台临时区也可写」 | 重复调用提醒 |

**结论**：

1. 没有项目用定期提醒来区分工作区和临时区。分工都写在静态提示词或环境信息里。
2. claude-code 最值得借鉴的是「把临时区的信任级别明确告诉模型」。我们读写 `scratch/` 不会触发额外的工作区外审批，只差在提示词里说清楚（E3）。
3. claude-code 的 scratchpad 在系统 tmp 下，从不整理，靠系统清理。我们的 `scratch/` 长期保留并在 Files 面板展示，定位更接近「实验记录本」，所以需要轻量整理规范（E4），不能照搬。
4. claude-code 的子代理提示词不提 scratchpad；我们的子代理提示词已经覆盖，这点比它完整。

## 3.2 LayerFS

[Ephemeral-AI-Lab/layerfs](https://github.com/Ephemeral-AI-Lab/layerfs) 是给 agent 用的分层文件系统，口号是「干活的地方用完就扔，留下的历史要可靠」。

| LayerFS 做法 | 我们借鉴什么 | 不借鉴什么 |
|---|---|---|
| 工作区结束时必须显式 commit 或 discard，绝不隐式保留（`docs/general/concepts.md`） | 任务快完成时轻量自查自己建的 `scratch/` 文件，明确留什么、清什么，而非一直堆着不管（E4） | — |
| `.lww` 规则区分手写文件和工具可再生成的文件 | 整理标准：保留能复现的脚本和结论，清理可再生成的输出（E4） | — |
| 接入 DSH 后，agent 的当前目录只放临时文件，项目只能通过 SDK 访问 | 用机制配合轻量规范来引导：`scratch/` 不触发额外工作区外审批、工作区外写入要审批 | 不改变 agent 当前目录就是用户工作区的常规体验 |
| FUSE 视图、SQLite 存储、按 agent 分支与冲突检测 | — | 不给用户的真实仓库包一层虚拟文件系统；子代理并行写代码以后真有需要再考虑 git worktree |

## 3.3 用户上传文件（供后续议题使用）

本轮不实施，结论已记入 [00 §0.7](00-discussion.md)。要点：多数项目把上传文件单独存放，不放工作区，也不放临时区；先存盘，再把内容和路径一起发给模型；模型没有视觉能力时，仍保存文件，但改为发送路径说明。
