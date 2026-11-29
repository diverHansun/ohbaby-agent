# 双工作区文件系统与 Files 面板改造

本议题于 2026-11-27 开启，目标是打通 `ohbaby-agent` 的用户工作区（`Workspace`）与会话试验区（`~/.ohbaby/sessions/<ownerId>/scratch/`），让两个空间各司其职、协同工作，并解决无工作区（`No workspace`）会话共享 `default/` 导致文件混杂的前置问题。

> **文档性质**：本目录及关联的模块/前端设计文档属于规划期交付物，用于指导后续开发与验收，不包含本会话内的代码实施。

## 轮次与阶段总览

本议题统一在 `improve-1/` 内按 4 个可独立交付与验收的 `Stage` 推进，不提前拆轮。

| 轮次 | 阶段 | 范围 | 当前状态 |
|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | Stage 1 | 前置底座：无工作区会话路由身份与执行目录解耦、`scratch/` Git 边界、终端目录对齐、删会话文件数提示、系统提示词与 `<system-reminder>` 双区分工 | 规划完成，待实施 |
| [improve-1](improve-1/02-optimization-plan-and-change-scope.md) | Stage 2 | 后端双区文件服务：按目录懒加载、软链接安全边界、按展开目录与预览父目录的非递归 `fs.watch` + SSE 实时刷新、外部打开（VS Code / Cursor / Finder / Explorer） | 规划完成，待实施 |
| [improve-1](improve-1/02-optimization-plan-and-change-scope.md) | Stage 3 | 前端右侧栏 `Files` 面板升级：左预览 + 右 VSCode/Cursor 风格文件树、顶部 `[ Workspace \| Session ]` 切换、实时无感刷新、纯只读右键菜单、预留 `openFile(ref)` | 规划完成，待实施 |
| [improve-1](improve-1/02-optimization-plan-and-change-scope.md) | Stage 4 | `Attach as context (@)`：从文件树右键或预览区将文件引用插进聊天输入框，形成浏览到提问的闭环 | 规划完成，待实施 |
| [improve-2](improve-2/00-discussion.md) | Stage 1 | **2026-11-29 开启**，起因是 improve-1 验收后细化文件系统分工：按角色分工（Workspace 放当前项目或明确要求的正式项目 / `scratch/` 作实验记录本与简单交付物、回答附件暂存区 / 系统 `/tmp` 作草稿纸）、准确说明 scratch 信任级别、谁产生谁清理（子代理交回前自清、主代理任务快完成时轻量自查）；只改提示词，部分修订 improve-1 D5；采用开放式结构为后续 Web 上传 `uploads/` 留口 | 已实施，待验收 |

## 本议题文档地图（`plan-code-improvement`）

| 文档 | 内容 |
|---|---|
| [00-discussion.md](improve-1/00-discussion.md) | 讨论记录与已确认边界（含 6 项拍板结论与 Pi 评审采纳点） |
| [01-problem-analysis-and-current-state.md](improve-1/01-problem-analysis-and-current-state.md) | 现状分析、七维诊断、跨模块一致性与 SWE 原则审视（基线 `main @ 39ab6863`） |
| [02-optimization-plan-and-change-scope.md](improve-1/02-optimization-plan-and-change-scope.md) | 4 阶段优化方案、架构决策表、改动面、协议与兼容说明、风险与回滚 |
| [03-reference-projects.md](improve-1/03-reference-projects.md) | `code-cli/` 周边项目（ZCode、dsh、kimi-code、codex、opencode、Step-Code）对比与借鉴结论 |
| [04-test-and-acceptance.md](improve-1/04-test-and-acceptance.md) | 测试范围、4 个 Stage 的关键用例、回归清单、验收门与对抗性审查要点 |

### improve-2 文档地图

| 文档 | 内容 |
|---|---|
| [00-discussion.md](improve-2/00-discussion.md) | 已确认决策 E1–E6，以及后续 Web 上传的兼容前提（§0.7） |
| [01-problem-analysis-and-current-state.md](improve-2/01-problem-analysis-and-current-state.md) | 提示词、权限与运行时现状，以及六处缺口（基线 `ac5a7436`） |
| [02-optimization-plan-and-change-scope.md](improve-2/02-optimization-plan-and-change-scope.md) | 决策表、目标提示词文本、关键改动清单、风险与回滚 |
| [03-reference-projects.md](improve-2/03-reference-projects.md) | claude-code、codex、pi、kimi-code、ZCode、deepseek-harness 与 LayerFS 的借鉴结论 |
| [04-test-and-acceptance.md](improve-2/04-test-and-acceptance.md) | 审批行为前置核实、行为场景、回归清单与发布门 |
| `05-implementation-acceptance.md` | 本轮实施完成后由验收模式写入 |

## 双向关联的专职设计文档

本议题在 `problem-lists/` 下负责全局统筹与棕场改造计划；新建后端文件服务与前端 `Files` 面板的详细规格沉淀在对应模块目录下，三套文档双向互指、不重复撰写：

| 专职文档集 | 方法 | 路径 | 职责分工 |
|---|---|---|---|
| 后端双区文件服务与实时监听模块设计 | `plan-module-design` | [docs/ohbaby-server/dual-workspace-files/README.md](../../ohbaby-server/dual-workspace-files/README.md) | 后端模块的职责边界、内部架构、数据模型、数据流与 HTTP/SSE/外部打开接口、非功能安全约束与测试策略 |
| 前端 Files 面板设计（精简模式） | `plan-frontend-design` | [docs/ohbaby-web/2026-11-27-dual-workspace-files/README.md](../../ohbaby-web/2026-11-27-dual-workspace-files/README.md) | 前端用户任务、双栏线框与视觉方向（参考 Codex / Claude App）、组件与页面状态矩阵、接口与状态映射、前端测试与视觉验收 |

## 相关前置文档

- [无工作区会话与设置后端（2026-10-20）](../2026-10-20-workspaceless-sessions-and-settings/README.md)：建立了 `~/.ohbaby/workspace/default` 单实例模型与会话换工作区机制；本议题 Stage 1 在不打破 `InstanceStore` 单实例约束的前提下补齐无工作区会话的文件隔离。
- [全局单 Daemon（2026-07-11）](../2026-07-11-global-single-daemon/README.md)：`InstanceStore` 与 `x-ohbaby-directory` 请求路由基线。
- [Web 会话搜索（2026-11-25）](../../ohbaby-web/2026-11-25-session-search/README.md)：复用现有全局 `Cmd+K` 搜索框，本轮预留文件引用接口，文件搜索本身放后续议题。
