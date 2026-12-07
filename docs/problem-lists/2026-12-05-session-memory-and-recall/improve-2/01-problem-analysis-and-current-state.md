# 1. 问题基线与当前实施状态（improve-2：跨次压缩继承 `<read-files>` / `<modified-files>`）

> 时间口径：分析基线为 `main@946e5adb`（2026-12-07），代码路径除注明外均相对 `packages/ohbaby-agent/src/`。

---

## 1.1 问题陈述

1. **多轮压缩必丢早期文件路径**：`core/context/context-manager.ts:822-830` 的 `candidateText` 调用 `extractFileOps(historyToCompress)` 时，只扫描本次退休消息里的 tool parts，不读取上一代 `context-summary` 的持久化路径清单（而同一文件 `L804-820` 的 `imageSnapshotPaths` 已经会读取上一代 `part.metadata?.imageSnapshots`）。
2. **四个存量准确性与安全缺陷**：`core/context/file-ops.ts:8-43` ① 不检查 `part.state.status === "completed"`，失败/报错/中止/未完成调用会混入清单；② 不检查 `dry_run`/`metadata.dryRun`，`edit`/`write` 试跑也会标成已修改；③ 未从 `read` 扣除 `modified`；④ 仅按工具名 + 原始 `input` 提取——而 `core/tool-scheduler/scheduler.ts:1913-1919` 允许注册同名 `scoped override` 工具，纯靠工具名和返回 metadata 无法防止非内建工具污染轨迹；且无 8 KiB 预算与转义保护。
3. **压缩阶段缺少 `workdir`，无法事后归一化**：`context-manager.ts:845-888` 的 `reviseCandidate`、`CommittableSummaryCandidate`、`CompactionRequest`、`AcceptedCompactionRequest`、`AssembledContext` 均不携带 `workdir`/`environment`，而三个内建工具的 `result.metadata` 也不含 `cwd`，事后在压缩阶段无法准确归一化相对路径。
4. **`bash` 精准单文件读未记录至宿主事实**：`tools/bash.ts:356-362,451-482` 仅在传入 `options.fileVersions` 时做 `observeShellFile` 5 元组校验且只更新内存锁，未向宿主持久化可信只读路径。
5. **候选对象与预算门未感知 `fileOps` 极限降级**：`context-manager.ts:106-135,845-889,1027-1031,1207-1215,1286-1388,1657-1665` 在 `SUMMARY_BODY_TOKENS`（16,384）或总请求预算极度吃紧时（连 `<read-files>` 标签与省略行都放不下），缺少“整块不渲染以保全压缩成功”的最终降级规则。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：
- 真实内建文件读写工具仅有 `read`、`write`、`edit`（`tools/builtin.ts:41-69`，无内建 `apply_patch`）+ `bash` 5 元组校验后的只读观察；`view_image` 不计入 `<read-files>`。
- 宿主在工具执行完成落库前仅对 WeakMap 确认的真实内建工具写入受控内部事实（同时使用当场可用的 `environment.workdir` 完成纯词法归一化），并对非内建工具剥离/覆写该字段；老会话无宿主标记时仅做保守兼容回填。
- 只做轻量有界路径轨迹，与 `/rewind files` 彻底解耦。

---

## 1.3 `core/context`、`core/tool-scheduler` 与 `tools` 现状锚点

- **`core/tool-scheduler/scheduler.ts:1913-1919`** & **`tool-admission.ts:48-55`**：允许注册同名 `scoped override`，唯有 WeakMap 可区分真实内建实现对象；调度器完成工具执行时直接持有 `request.environment?.workdir`。
- **`tools/builtin.ts:41-69`**：内建文件工具为 `read`（`read-file-page.ts:279-293` → `metadata.path`）、`edit`（`edit.ts:42-44,140-146,171-179` → `metadata.path`, `metadata.dryRun`）、`write`（`write.ts:41,128-136,158-168` → `metadata.path`, `metadata.dryRun`）与 `bash`（`bash.ts:451-482`、`bash-read.ts:68-82`、`file-versions.ts:8-17,41-45`）。
- **`core/context/tool-metadata-projection.ts:169-172`**：模型可见 `<tool_metadata>` 按显式白名单投影，宿主内部字段 `__hostFileOp` 绝不进入 wire。
- **`core/context/context-manager.ts:106-135,249-254,822-890,918-988,1027-1031,1207-1215,1286-1388,1632-1665,1776`**：支持多 active 摘要输入，`reviseCandidate` 统一重算 `snapshot` 与 `newTokens`，`prepare()` 在 `bodyTokens <= 0` 时返回 `false` 导致压缩失败。

## 1.4 SWE 原则审视摘要

- **事实在源头归一化**：在工具完成当下（同时拥有 WeakMap 真实身份与 `environment.workdir`）一次性生成不可伪造的规范化宿主事实，既防 `scoped override` 伪造，又避免把 `workdir` 硬塞进 4 层无关的压缩结构体。
- **零阻塞降级**：`fileOps` 是辅助轨迹，预算极限下允许整块不渲染，绝不拖垮核心压缩。
