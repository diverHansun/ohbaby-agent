# 双区文件服务与实时监听模块设计（`ohbaby-server`）

本目录按 `plan-module-design` 规范，定义 `packages/ohbaby-server` 中负责**双工作区只读文件浏览、内容读取、非递归实时监听与外部应用打开**的核心后端模块。

## 双向关联文档

- **议题总纲与棕场计划（`plan-code-improvement`）**：[docs/problem-lists/2026-11-27-dual-workspace-files/README.md](../../problem-lists/2026-11-27-dual-workspace-files/README.md)（特别是 [00-discussion.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/00-discussion.md) 与 [02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/02-optimization-plan-and-change-scope.md) Stage 2）
- **前端消费方设计（`plan-frontend-design`）**：[docs/ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md](../../ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md)

## 模块文档顺序

| 序号 | 文档 | 核心内容 |
|---|---|---|
| 1 | [goals-duty.md](goals-duty.md) | 设计目标、职责边界与非职责声明 |
| 2 | [architecture.md](architecture.md) | 内部子组件分层、依赖方向、目录布局与架构取舍 |
| 3 | [data-model.md](data-model.md) | 统一文件引用 `FileRef`、目录条目、监听订阅与外部打开目标模型 |
| 4 | [dfd-interface.md](dfd-interface.md) | 上下文、4 条核心数据流、HTTP / SSE 逻辑接口与数据归属 |
| 5 | [non-functional.md](non-functional.md) | 路径安全、软链接边界、命令防注入、资源上限与跨平台约束 |
| 6 | [test.md](test.md) | 测试范围、高风险场景、集成边界与验证策略 |

> 注：本模块不含复杂多步骤业务编排，`use-case.md` 省略，核心调用流由 `dfd-interface.md` 与前端 `01-use-cases.md` 完整覆盖。
