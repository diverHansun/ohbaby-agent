# 双工作区 Files 面板前端设计（`ohbaby-web` · 精简模式）

本目录按 `plan-frontend-design` **精简模式**撰写，覆盖 `apps/ohbaby-web` 右侧栏 `Files` 面板升级（Stage 3）的行为、布局、交互、接口映射与前端验收口径。原 Stage 4（右键 `Attach as context (@)`）和 `Open in > Terminal` 已于 2026-11-28 移出本期，见 [00 §5 变更记录](00-goal-duty.md#5-变更记录)。

## 图形文件预览（2027-01-01）

当前会话的 `visuals/*.html` 支持交互预览和单文件下载，子目录同样适用。模型在最终回答中给出链接后，宽屏空闲时可自动展示。源码始终取自本地或 SSH 会话文件，下载时再打包 Three.js。普通 HTML 只看源码。独立 SVG 用图片预览，`.mmd` 和 `.mermaid` 复用会话图表渲染器。三类预览都能切换到源码，带行号的链接直接定位源码。

详见 [Visual 展示流程](../inline-visual/architecture.md) 和 [验收记录](../../problem-lists/2026-12-31-inline-visual/improve-2/04-test-and-acceptance.md)。下文记录初版 Files 设计。

## 双向关联文档

- **议题总纲与棕场计划（`plan-code-improvement`）**：[docs/problem-lists/2026-11-27-dual-workspace-files/README.md](../../problem-lists/2026-11-27-dual-workspace-files/README.md)（对应 [02 优化方案](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/02-optimization-plan-and-change-scope.md) Stage 3）
- **后端接口与实时推送契约（`plan-module-design`）**：[docs/ohbaby-server/dual-workspace-files/dfd-interface.md](../../ohbaby-server/dual-workspace-files/dfd-interface.md)

## 文档清单与精简说明

| 文档 | 状态 | 内容 |
|---|---|---|
| [00-goal-duty.md](00-goal-duty.md) | 必写 | 前端目标、核心用户任务、职责边界与非职责 |
| [01-use-cases.md](01-use-cases.md) | 必写 | 核心用例、正常/异常流程与会话绑定差异 |
| [03-ui-layout-style.md](03-ui-layout-style.md) | 必写（不可省） | 设计原则、Codex / Claude App 视觉参考、ASCII 线框、响应式断点、术语表、视觉验收口径与实现约束摘要 |
| [04-interaction-states.md](04-interaction-states.md) | 必写 | 组件级状态、面板与预览状态矩阵、右键菜单及键盘/焦点交互语义 |
| [06-data-api-state.md](06-data-api-state.md) | 必写 | 后端 API 映射、Tab 与树状态管理、watch 同步与 SSE 刷新策略、错误码映射、`openFile(ref)` 预留 |
| [08-test-acceptance.md](08-test-acceptance.md) | 必写 | 自动化组件/集成测试场景、浏览器走查与视觉验收清单 |

> **精简模式省略说明**：本特性寄生于既有的 `ohbaby-web` 壳层与 `SidePanel` 架构中，沿用项目既有的设计系统、组件库与性能基线（见 [docs/ohbaby-web/architecture.md](../architecture.md) 与 [docs/ohbaby-web/ui/components.md](../ui/components.md)），因此省略独立的 `02-architecture.md`、`05-components.md` 与 `07-quality.md`，必要约束已并入 `03`、`04` 与 `06`。
