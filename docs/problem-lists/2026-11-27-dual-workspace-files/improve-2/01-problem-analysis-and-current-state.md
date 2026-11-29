# 1. 现状与问题分析（improve-2）

> 基线：`codex/dual-workspace-files @ ac5a7436`（2026-11-29）。本文只记录改造前的现状与问题，方案见 [02](02-optimization-plan-and-change-scope.md)。

## 1.1 问题陈述

improve-1 完成后，agent 已经知道有两个区：用户工作区（Workspace）和会话试验区（`scratch/`）。对照实际使用和代码现状，还有六处没说透或不够准确的地方：

1. **「交付物放工作区」写太宽，`scratch/` 写太窄。** 实际对话中（例如工作区绑在 `~/Projects` 这类多项目容器目录，让 agent 找 10 张图片展示），模型会把「用户要看的图片 / 附件」当成交付物，擅自在工作区新建目录下载素材。只有属于当前项目的改动，或用户明确要求新建项目 / 文件夹、指定存进工作区时才该写工作区；独立素材、回答附件和简单交付物默认应先放 `scratch/`。
2. **`/tmp` 被一刀切禁掉了。** 提示词写着 `use it instead of /tmp`，导致一次性碎输出也全往 `scratch/` 里塞。`scratch/` 会长期保留并在 Files 面板展示，杂物一多，用户很难一眼看出这次任务留下的有效过程和结果。
3. **提示词没说明 `scratch/` 的审批边界。** 代码已经把 `session-scratch` 放到和工作区同级的写入 / Shell 可信根里，不会触发额外的工作区外审批，但提示词没提这件事，agent 不知道可以放心用。
4. **缺少「保持整洁」的轻量整理习惯。** 提示词只讲了「往哪写」，没讲任务快结束时怎么回顾和清理自己留下的杂物，也没点明要保护无工作区（`scratch === cwd`）下的交付物以及放在 `scratch/` 里的回答附件。
5. **子代理缺少分工判断法和自清理意识。** `subagents/base.md` 没讲清「什么该留、什么该放 `/tmp`」，也没约定「不为杂物在工作区建目录」和「交回结果前自己清理自己前缀下的碎文件」。
6. **需要给后续 `uploads/` 留出自然扩展口。** 提示词写法不能把会话目录写死成「只有 scratch」，也不能把区域数量写死成「三个」，以便以后直接追加上传区说明。

## 1.2 已确认的分工边界

见 [00 §0.4](00-discussion.md)：

| 区域 | 定位 | 维护方式 |
|---|---|---|
| Workspace | 正式项目与明确落盘的成品：属于当前项目的代码、测试、文档，或用户明确要求新建的项目 / 文件夹 | 用户负责；agent 只清自己额外带进来的临时文件，不擅自建目录放素材或附件 |
| `scratch/` | 实验记录本与暂存区：有过程或结果价值的脚本、笔记、交接产物，以及不属于当前项目的下载素材、回答附件和简单交付物 | 谁产生谁清理；子代理交回前清自己的碎文件，主代理在任务快完成时轻量自查（保留用户要的文件和回答附件） |
| 系统 `/tmp` | 草稿纸：一次性的、可重新生成的碎输出（优先直接留在命令标准输出里，确实需要文件时再用） | 操作系统清理 |

## 1.3 现状：提示词与测试

### 1.3.1 主代理提示词

`packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` 的 `# Workspace and session scratch`（L149–154，加上 `## Images` 后顺延至 L161–169）：

| 条目 | 现状 | 问题 |
|---|---|---|
| Workspace（L150） | 写着放 `code changes, project tests, and user-requested docs or files` | `user-requested docs or files` 过宽，容易让模型把回答附件和下载素材误放进工作区，甚至在容器目录里新建子文件夹 |
| Session scratch（L151） | 写着 `Use it instead of /tmp`，只列了实验脚本、草稿和交接产物 | 与 E1、E2 冲突；没覆盖下载素材 / 简单交付物；缺少判断法与「不触发额外工作区外审批」说明 |
| Write only when needed（L152） | 短结论直接回复，不无条件写报告 | 保留 |
| Shared scratch（L153） | 主子代理共用，按前缀区分；plan mode 限制 | 保留；缺少「子代理交回前自清、主代理收尾自查」的分工 |
| Unavailable scratch（L154） | 不可用时不猜路径、不默默回退到工作区 | 保留 |
| `spawn` 派单（L82） | 需要写交接文件时给子代理指定 scratch 前缀 | 保留，无需修改 |

**缺失**：缺少总体的分工判断准则，也缺少任务快完成时的轻量整理规范（含无工作区交付物保护）。

### 1.3.2 子代理提示词

`packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md`：

| 条目 | 现状 | 问题 |
|---|---|---|
| Returning Your Result（L31） | 大的产物写 `scratch/`，回报绝对路径 | 保留；被 `prompt-assets.unit.test.ts` L104 断言 |
| Workspace（L36） | 只放分配的交付物 | 保留 |
| Session scratch（L37） | 写着 `use it instead of /tmp` | 与 E2 冲突；缺少准确的审批说明 |
| Shared scratch（L38） | 用分配的前缀，不动别人的文件；只读任务不写 | 保留；缺少「交回前清理自己前缀下的碎文件」（E5） |
| Unavailable scratch（L39） | 不可用时不猜路径 | 保留 |

**缺失**：缺少一句话的角色分工总纲。

### 1.3.3 生成与校验链路

- `.md` 源文件经 `packages/ohbaby-agent/scripts/generate-system-prompt-assets.mjs` 生成 `src/core/system-prompt/prompts/templates.generated.ts`。
- `pnpm --filter ohbaby-agent run prompt:check` 校验 `.md` 与生成文件一致；改了 `.md` 未重新生成会直接报错。

### 1.3.4 测试现状

`packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts` 负责验证模板资产一致性和关键规则断言。目前和本议题相关的只有 L104 一条（子代理回报 scratch 绝对路径），没有覆盖按角色分工、审批说明和整理规范。

## 1.4 现状：权限、沙箱与提醒（源码已核实）

本轮不改权限和运行时代码，核实代码是为了保证提示词里的每一句话都和真实行为对得上：

| 事实 | 代码锚点 | 对提示词措辞的约束 |
|---|---|---|
| `session-scratch` 在写入和 Shell 可信根内 | `src/core/tool-scheduler/scheduler.ts` L218–225（`isWriteTrustedRootKind`）；`src/sandbox/trusted-roots.ts` L86–92（`isShellTrustedRootKind`） | 读写 `scratch/` 不会触发 `external_directory_*` 审批 |
| `default` 权限级别下，普通 `write` / `edit` 仍走写入确认 | `src/permission/evaluator.ts` L105–106（`case "write": return ask(...)`） | 提示词不能说「写 scratch 完全免审批」，只能说「与工作区同等受信任，不触发额外的工作区外审批」 |
| `/tmp` 不在可信根内，且 Bash 重定向路径会被抽进沙箱预检 | `src/shell/analysis/parser.ts` L472（重定向目标进入 `paths`）；`src/sandbox/preflight.ts` L137–156（判入 `externalPaths`）；`src/core/tool-scheduler/scheduler.ts` L1329–1395、L1546–1632 | `write` / `edit` 写 `/tmp` 和 Bash 显式带 `/tmp/...`（如 `echo x > /tmp/a.txt`）都会触发外部路径审批；提示词不能承诺 `/tmp` 免审批，应提醒不想打断用户时可改放 `scratch/` |
| 没有独立 `delete` 工具，删文件走 Bash `rm`，且 `rm` 不在默认自动放行白名单内 | `src/shell/command-classifier.ts` L112–114（`rm` 判为 `mutating`，`rm -rf` 判为 `dangerous`）；`src/shell/analysis/default-approval.ts` L66–115 | `rm <scratch>/...` 不触发工作区外审批，但在 `default` 模式下会触发普通 Bash 审批；因此收尾整理定位为「轻量自查、按需清理」，不搞每轮频繁删文件，也不做死板仪式 |
| 上下文压缩后，environment reminder 会自动重新注入 scratch 路径 | `src/services/reminder/index.ts` L77–88、L138–144；`src/services/reminder/environment.ts` L9–41（`audience: "both"`） | 不需要新增定期 reminder，也不需要改 `environment.ts` 格式 |

## 1.5 跨模块一致性

- **Files 面板**（improve-1 D3）：`Session` 视图只展示 `scratch/`。保持 `scratch/` 整洁能直接提升面板可读性。
- **无工作区会话**（improve-1 D1）：此时 `scratch/` 就是当前工作目录，用户要的交付物也在这里，整理规范必须明确排除交付物。
- **会话删除**（improve-1 D1）：删除会话时一起删 `scratch/` 并提示文件数，本轮不改这一行为。
- **后续 Web 上传**（[00 §0.7](00-discussion.md)）：上传文件预计放在与 `scratch/` 平级的 `uploads/`；本轮整理只碰 agent 自己在 `scratch/` 内建的文件，完全兼容。

## 1.6 改动影响面

只涉及静态提示词、生成文件和单元测试，不涉及权限、沙箱、reminder、协议或前端：

- `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`
- `packages/ohbaby-agent/src/core/system-prompt/prompts/subagents/base.md`
- `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`（自动生成）
- `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`

## 1.7 SWE 原则审视

- **KISS / YAGNI**：问题出在规则表述，用最小改动（重写两份提示词小节）解决，不提前引入定期 reminder、自动清理任务或权限特例。
- **单一事实来源**：文件系统分工规范只放在两份静态提示词的同名小节，不在 `environment.ts` 或工具描述里重复维护。
- **前缀缓存稳定**：两份 `.md` 不含动态路径或状态，Prompt Cache 仅在文本更新后的首轮失效一次。
- **可逆性**：纯文本和测试改动，回滚只需还原文件并重新生成资产。

## 1.8 与既有文档的关系

- **部分修订** [improve-1 00 D5](../improve-1/00-discussion.md) 中「用 `scratch/` 代替 `/tmp`」的说法；D5 其余结论不变。
- improve-1 的 [05 验收文档](../improve-1/05-implementation-acceptance.md) 保持原样，不回填。
