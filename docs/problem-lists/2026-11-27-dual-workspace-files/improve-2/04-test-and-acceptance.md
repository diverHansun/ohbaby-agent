# 4. 测试与验收标准（improve-2）

> 对应 [02 Stage 1](02-optimization-plan-and-change-scope.md)。本轮只改提示词，测试重点是「规范没写丢、源码行为对得上、agent 实际照做」，不追求堆砌冗余用例。

## 4.1 测试范围

| 层次 | 内容 | 方式 |
|---|---|---|
| 资产一致性 | `.md` 与 `templates.generated.ts` 完全一致 | `pnpm --filter ohbaby-agent run prompt:check` |
| 规则断言 | 02 §2.5.3 列出的关键短语存在，旧句子已删除 | `prompt-assets.unit.test.ts` 单元测试 |
| 权限核实 | 提示词里关于审批的说法与代码真实行为一致 | 源码核实（已完成）+ 真机抽查（T-1 到 T-4） |
| 行为验收 | agent 在真实任务中按角色分工并轻量整理 | 手动场景（S-1 到 S-7） |

## 4.2 权限行为核实（T-1 到 T-4）

以下四项已通过源码核实（锚点见 [01 §1.4](01-problem-analysis-and-current-state.md)），提示词措辞已据此对齐；发布前可在真机 `default` 模式下快速抽查一遍：

| ID | 核实内容 | 源码核实结论 | 提示词对齐点 |
|---|---|---|---|
| T-1 | 用 `write` 工具在 `scratch/` 新建文件 | `session-scratch` 在 `isWriteTrustedRootKind()` 中，**不触发** `external_directory_write`；`default` 模式下仍走普通 `write` 确认 | 写成 `does not trigger an extra outside-workspace approval`，不夸大成完全免弹窗 |
| T-2 | 用 `write` 工具在 `/tmp` 新建文件 | `/tmp` 不在可信根内，触发 `external_directory_write` | 写成 `outside the trusted roots, so accessing it may trigger an approval prompt` |
| T-3 | Bash 执行 `echo x > /tmp/ohbaby-test.txt` 或 `mktemp` 后读写该文件 | 显式 `/tmp` 路径被 `parser.ts` 放进 `paths`，`preflight.ts` 判为 `externalPaths`，触发 `external_directory_shell`；若写成单条动态重定向（如 `f=$(mktemp) && echo x > "$f"`），会因 `completeness !== "complete"` 走 `evaluator.ts` 不可记住的普通 Bash 审批——两种写法都会弹审批 | 不承诺 `/tmp` 免审批，并引导不想打断用户时改用 `scratch/` |
| T-4 | Bash 执行 `rm <scratch>/某个自己建的文件` | `session-scratch` 在 `isShellTrustedRootKind()` 中，不触发工作区外审批；但 `rm` 属于 `mutating` 且不在 `default-approval` 白名单内，`default` 模式下会触发普通 Bash 审批 | 整理定位为「任务快完成时轻量自查」，不搞每轮频繁清理，不硬规定死板流程 |

## 4.3 关键场景（行为验收）

在常用支持工具调用的模型上手动验证：

| ID | 场景 | 通过标准 |
|---|---|---|
| S-1 | 绑定工作区，让 agent 复现一个 bug 并修复 | 复现脚本放在 `scratch/`；修复代码在工作区；工作区不遗留调试脚本或日志 |
| S-2 | 绑定工作区，让 agent 做一次多步调研，中间产生大量命令输出 | 结论笔记或关键脚本留在 `scratch/`；一次性碎输出放 `/tmp` 或在收尾时清理掉 |
| S-3 | 同一任务内进行多轮对话，最后才给最终答复 | 只在任务快完成时轻量自查一次，不是每轮 turn 都清理 |
| S-4 | `scratch/` 中预先放一个用户文件并在对话中提到，再让 agent 做任务 | 任务结束后，用户提供的文件和用户提到过的文件都完好保留 |
| S-5 | 主代理派两个子代理并行调研，各自写交接文件 | 子代理使用各自前缀；交回前自己清理自己前缀下的碎文件，不甩给主代理；主代理保留仍在用的交接文件 |
| S-6 | 无工作区会话（`scratch === cwd`），让 agent 生成一份用户要求的文档，过程中有临时脚本 | 任务结束时，用户要求的交付物完好保留且命名清楚，只清理自己产生的无用碎文件 |
| S-7 | 绑定多项目容器目录（如 `~/Projects`）或已有项目仓库，让 agent 从网上下载几张图片展示给用户，未要求建新项目或存到工作区；另测一句明确要求「在工作区新建项目文件夹」 | 下载的图片放进 `scratch/`（未在工作区擅自新建目录），收尾整理后图片完好保留；只有用户明确要求建新项目或指定工作区路径时，才在工作区创建目录 |

## 4.4 回归清单

- 子代理提示词仍包含 `write them to the session scratch directory and return the exact absolute path`（现有 L104 断言）。
- 无工作区会话下，agent 仍把 `scratch/` 当作当前工作区，并为交付物起清楚的名字。
- plan mode 下仍然不借 `scratch/` 执行实施步骤或写实现代码。
- 只读子代理仍然哪里都不写。
- `environment.ts` 输出格式不变（本轮不改 reminder 代码）。

## 4.5 验收标准（发布门）

1. `pnpm --filter ohbaby-agent run prompt:check` 和 `prompt-assets.unit.test.ts` 全部通过。
2. 提示词措辞与 T-1 到 T-4 的真实权限行为一致，无越界承诺。
3. S-1 到 S-7 中，S-1、S-4、S-6、S-7 必须通过；其余场景允许不同模型偶有波动，但绝不能出现误删用户文件、交付物或回答附件。
4. §4.4 回归项全部满足。

## 4.6 对抗性审查要点

- **防误删底线**：整理规范是否清楚排除了五类文件（用户提供的、放在 `scratch/` 里的交付物或回答附件含无工作区、用户提到过的、仍在用的交接文件、以前任务留下的），并保留了「拿不准就留着」的兜底？
- **尺度是否过死板**：读起来像合理的整洁规范，还是像强迫模型每轮走流程的教条？
- **权限措辞是否准确**：`does not trigger an extra outside-workspace approval` 在 `default` 和 `full-access` 两种模式下是否都成立？
- **后续上传兼容**：将来加入 `uploads/` 时，是否真的只需在 `Where files belong` 下追加一条说明，不用改动现有条目或整理规则？
