# 4. 测试与验收标准（improve-1：tool-results/ 只读免审批与结构化回执）

> **执行命令约定**：实施前确认当前 worktree 已完成 `pnpm install`。全部定向门禁**必须从仓库根目录逐文件执行 `pnpm exec vitest run <单个文件>`**（或核对 Vitest 输出中实际通过测试文件集合与下方期望清单 **100% 集合一致**且每个文件通过用例数 > 0），杜绝因已存在文件通过而掩盖待新建文件缺失的假绿。

---

## 4.1 测试范围

- **单元测试**：`trusted-roots.ts` 纯路径判定、`capped-output-file.unit.test.ts`（**待新建**，结构化回执 + `legacyOutputFileNotice`）、`tool-metadata-projection.unit.test.ts`（新旧尾注历史重放 `endsWith` 兼容与错误封装）、`output-guard.ts` 与 `tools/utils/output.ts` 双层 `spillExempt`。
- **集成测试**：`ToolScheduler` + `SandboxLease` + 真实文件系统（WeakMap 绑定与单层 `execute`、同源取参防参数走私、缺省 `"."`、目录子项 `deny` 直拒含父目录已获批场景、同步 `resolvePath` `ENOENT` 逃逸拦截、`read`/`view_image` `O_NOFOLLOW` + `(dev, ino)` 绑定、Windows 保守回落、主/子/side chat 共享 vs fork 隔离、层一 `glob`/`list` + 层二超限成功/错误 `spillExempt`、`view_image` 媒体快照）。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
| :--- | :--- | :--- | :--- | :--- |
| T1 | 5 个内建只读实现对象显式传参读取同 owner `tool-results/` | 集成 | 100 次合法只读回查：新增 `external_directory_read` 询问 **0 次**，可读片段正确 **100%**；主/子/side chat 均可只读同 owner 文件 | Stage 1 |
| T2 | 权限三态与**子项 `deny` 直接拒绝（含已批父目录）** | 集成 | ① 命中工具/路径 `deny` 必拒绝；② 目录型工具（`glob`/`grep`/`list`）扫描 `sessionRules` 命中目标目录或任一子路径 `deny` 时**直接拒绝整次调用（不回落审批，哪怕父目录此前已获外部读审批也不执行）**；③ 命中既有运行时 `ask` 必询问；④ 仅取消 5 工具默认 `external_directory_read` 询问 | Stage 1 |
| T3 | 同源取参防参数走私、WeakMap 防冒充与缺省 `"."` | 集成 | 同时传入 `path`（指向 `tool-results/`）与 `file_path`（指向工作区外）调 `read` 时，严格按 `file_path` 判定不豁免；`write`/`edit`/`bash`/同名 `scoped override`/自定义工具/MCP 均不享受白名单（沿用原规则）；`glob`/`grep`/`list` 缺省 `path`（`"."`）不进白名单与 `spillExempt`；`<session-storage>/subagents/` 仍走外部读审批；`withFileAccess` 单层包裹 `execute` | Stage 1 |
| T4 | 越界、同步 `ENOENT` 回退、`O_NOFOLLOW` 与 `(dev, ino)` 句柄绑定 | 集成 | 兄弟 owner、fork 读源 owner、`tool-results-evil/`、`tool-results` 目录软链、目标软链（`read` 与 `view_image` 经 `readFilePage` / `text-files.ts` opt-in 参数走 POSIX `O_NOFOLLOW` + `(dev, ino)` `fstat` 拒绝）、`ENOENT` 经父目录软链同步 `resolvePath` 抛错拒绝、Windows 大小写敏感不确定根保守回落审批：未授权放行 **0 次**；`edit.ts:93` / `write.ts:79` 共用 `openRegularFile` 行为无回归 | Stage 1 |
| T5 | 双层 `spillExempt` 专项（层一、层二与正对照） | 单测/集成 | ① **层一**：`glob`/`list` 触发 `persistDisplayedOutput`；② **层二**：喂入 >64 KiB 成功与错误结果触发 `guardToolOutput`；连续 100 次产生额外文本 spill **0 个**、严守 64 KiB/32 KiB 上限；③ **正对照**：普通工具超 64 KiB（含伪造 `metadata.spillExempt: true`）照常落盘 | Stage 2 |
| T6 | `view_image` 媒体快照、结构化回执与历史重放兼容 | 单测/集成 | ① `view_image` 免外部读询问且正常写展示媒体快照（独立于文本 spill 指标）；② `outputFileNotice` 对有路径状态给精准 `grep` + `read(offset, limit)` 指引，`unavailable` **不含检索路径指引**；③ 旧版 `outputFileNotice` 文本与 JSON 错误封装重放经 `tool-metadata-projection` 零重复尾注、零封装破坏 | Stage 2 |

---

## 4.3 集成边界与回归清单

- `initialTrustedRoots` 保持仅提供 `session-storage` 与 `session-scratch`；`web.ts:490` 与 MCP `writeToolBinaryOutput`（`mcp/integration/content-renderer.ts:195`）因 per-call 隔离永不获 `spillExempt: true`。
- 回归：工作区外普通读取、既有已记住外部读授权、`session-scratch` 读写与 shell 信任、`bash` 64 KiB 安全网均无回归。

---

## 4.4 验收标准（发布门 · 逐文件执行防漏跑）

> 下列命令均从仓库根目录运行，每一条必须独立退出 0 且打印通过用例数 > 0：

| 项 | 套件状态 | 根目录逐文件验证命令 |
| :--- | :--- | :--- |
| 免审批、子项 `deny` 直拒与同源取参 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/tools/session-storage.scheduler.integration.test.ts` |
| 调度器白名单、三态权限与双层 `spillExempt` | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/core/tool-scheduler/scheduler.unit.test.ts` |
| Sandbox 路径边界与 Shell 拒放 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/sandbox/path-boundary.integration.test.ts` && `pnpm exec vitest run packages/ohbaby-agent/src/sandbox/preflight.unit.test.ts` |
| 大输出落盘与 `spillExempt` 正反对照 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/tools/tool-output-persistence.integration.test.ts` |
| 结构化回执与 `legacyOutputFileNotice` | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/utils/capped-output-file.unit.test.ts` |
| 历史重放 `endsWith` 与错误封装兼容 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts` |
| 类型与代码检查 | 全仓门禁 | `pnpm typecheck && pnpm lint` |
| 独立复核 | 人工/Agent 门禁 | Codex GPT-6.2-Astra High 在 `improve-1` 子分支逐条实跑并确认 100% 文件集合命中且用例数 > 0 |

---

## 4.5 对抗性审查要点

1. **攻击面：参数走私（同传 `path` 与 `file_path`）** — 防御：权限校验严格读取 `admission.pathParam` 与执行期同源。
2. **攻击面：`readTarget()` `ENOENT` 回退同步 `resolvePath` 或 `read`/`view_image` 打开前软链替换** — 防御：`resolvePath` 用同步 `fs.realpathSync.native` containment 抛错拒绝；`read`/`view_image` 用 POSIX `O_NOFOLLOW` + `(dev, ino)` 句柄 `fstat` 绑定；残余风险：父目录组件并发替换与 `list`/`grep`/`glob` 目录/子进程窗口属 OS 级残余边界。
3. **攻击面：已获父目录审批后递归工具绕过子项 `deny`** — 防御：目录型工具扫描 `sessionRules` 命中子路径 `deny` 直接拒绝整次调用，不回落审批。
4. **攻击面：升级回执文案导致旧会话重放双份尾注** — 防御：`tool-metadata-projection.ts` 同时识别新旧尾注。
