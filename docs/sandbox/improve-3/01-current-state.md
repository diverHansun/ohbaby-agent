# Sandbox improve-3：现状与问题（tool-results/ 只读边界）

> 对应全局议题：[长会话记忆增强 improve-1/01](../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/01-problem-analysis-and-current-state.md)。受影响的模块设计文档：`docs/sandbox/architecture.md`、`docs/sandbox/data-model.md`。

---

## 1. 当前职责与结构

`packages/ohbaby-agent/src/sandbox/trusted-roots.ts` 维护每个会话的可信根目录集合（`workspace`、`session-storage`、`session-scratch`、外部批准目录等），`sandbox/lease.ts` 统一通过 `trustedRoots.contains()` 校验文件读写路径，并通过 `isShellTrustedRootKind()` 过滤可交付给 `bash` preflight 的目录。

## 2. 为什么需要优化

- `isSessionSystemPath()`（`trusted-roots.ts:95-110`）将 `<session-storage>` 下除 `session-scratch` 外的一切路径（包含 `tool-results/` 与 `subagents/`）判为系统路径；`TrustedRootRegistry.contains()`（`L58-69`）排除了 `session-storage`。
- 导致模型回查自己落盘的大工具输出（`<session-storage>/tool-results/`）时，总被判定为外部目录并触发 `external_directory_read` 审批。
- `isShellTrustedRootKind()`（`L86-92`）采用排除式逻辑，若直接向 `TrustedRootKind` 追加新 kind，极易造成 `bash` 意外获得 `tool-results/` 访问权；若仅改调度器又会被 `lease.resolvePathForExisting()` 拦下。
