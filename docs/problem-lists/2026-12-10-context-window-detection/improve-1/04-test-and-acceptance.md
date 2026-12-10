# 4. 测试与验收标准

---

## 4.1 测试范围

| 类型 | 覆盖 |
| :--- | :--- |
| 单元测试 | `extractContextWindowTokens` 的字段读取与优先级；`defaultMaxOutputTokens` 与 `resolveEntryTokenLimits` 的默认输出 |
| 真实后端验证 | hansun-desktop 直连 Basalt；本机 omlx 回归 |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T1 | 条目只有 `meta: { n_ctx: 16384 }`（Basalt 形态） | 单元 | 返回 16384 |
| T2 | 条目同时有 `context_length: 1048576` 和 `meta: { n_ctx: 16384 }` | 单元 | 返回 16384 |
| T3 | `meta.n_ctx` 为 0、负数、非数字，或 `meta` 是数组、`null`、字符串；顶层有 `max_model_len: 65536` | 单元 | 返回 65536 |
| T4 | 只有 `meta: { n_ctx_train: 262144 }` | 单元 | 返回 `undefined`，最终按默认值 |
| T5 | `meta.n_ctx` 是数字字符串 `"16384"` | 单元 | 返回 16384，与顶层字段的处理一致 |
| T6 | hansun-desktop 在桌面会话里启动 Basalt，ohbaby 直连 `http://127.0.0.1:8080/v1` 添加模型 | 真实后端 | （a）设置页上下文显示「16,384 (detected)」，最大输出的占位文字显示「4,096 (default)」。（b）发送第一条消息：默认主代理的固定开销约 12.3K，超过 16K 窗口的输入预算 11,264，请求在本地被拦下，结束原因为 `context_overflow`，不会发到 Basalt。报错文案的改进由[小窗口下的压缩](../../2026-12-10-small-window-compaction/README.md)议题 W3 负责，本轮只要求不发出越界请求、不报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`。正常收发和长对话压缩在 32K 及以上窗口验证，不属本轮 |
| T7 | 本机 omlx 直连 | 真实后端 | 仍识别出 `max_model_len`（如 65536），结果不变 |
| T8 | 上下文 16,384 / 65,536 / 128,000 / 131,072 / 1,000,000，最大输出未填 | 单元 | 默认最大输出分别为 4,096 / 16,384 / 32,000 / 32,768 / 32,768，均不报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE` |
| T9 | 上下文 16,384，用户填了最大输出 8,000 | 单元 | 以用户值 8,000 为准 |
| T10 | 用户手填上下文 16,384（网关场景），最大输出未填 | 单元 + 浏览器 | 保存前，最大输出的占位文字已按输入的 16,384 显示「4,096 (default)」；保存后不再报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`（默认主代理在 16K 下首条消息仍会因固定开销被本地拦下，见 T6） |
| T11 | 用户填了比窗口还大的最大输出（如上下文 16,384、最大输出 32,768） | 单元 | 仍报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`，保留现有保护 |
| T12 | `defaultMaxOutputTokens` 极小输入（如 1、2、3、4096） | 单元 | 返回正整数（下限 1，4096 返回 1,024），不算出 0 |
| T13 | `modelProfiles.ts`：`normalizeUserProfile` 传 `contextWindowTokens: 16384` 且省略 `maxOutputTokens`，以及空模型名 fallback（4,096 窗口） | 单元 | 均按 `defaultMaxOutputTokens` 计算（4,096 / 1,024），不再出现窗口小于默认输出的不兼容预算 |

---

## 4.3 回归清单

- 现有 `context-window-probe.unit.test.ts` 用例全部通过，顶层字段的顺序不变。
- 用户手填的上限和最大输出仍然优先。
- 上下文 131,072 及以上、未填最大输出的条目，默认最大输出仍是 32,768。

**预期要改的现有测试**（它们锁定的是旧默认值）：

- `packages/ohbaby-agent/src/config/llm/__tests__/model-settings-automation.integration.test.ts`：L128-134（检测到 100,000，旧期望 32,768，新值 25,000）、L140-156 与 L337-352（16,384 旧期望报不兼容）。
- `tests/integration/adapters/ui-runtime/model-settings-automation.integration.test.ts:79-128`（24,000 旧期望报不兼容并拒绝提交）：改为显式填一个过大的最大输出，继续验证保护逻辑（即 T11）。
- `apps/ohbaby-web/src/ui/settings/SettingsDialog.integration.test.tsx:530-537`（128,000 检测值旧期望「32,768 (default)」，新值「32,000 (default)」）。
- 路由变化时检测值作废的逻辑不受影响。

---

## 4.4 验收标准

| 项 | 标准 | 如何验证 |
| :--- | :--- | :--- |
| 测试 | T1–T5、T8–T11 有测试，全部通过；上面列出的现有测试已按新默认值更新 | `pnpm test:unit` |
| 类型与格式 | 类型检查、lint、格式检查通过 | `pnpm typecheck`、`pnpm lint`、`pnpm format:check` |
| 真实后端 | T6、T7 有记录（截图或 `/v1/models` 响应加设置页显示） | hansun-desktop、本机 |

---

## 4.5 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
| :--- | :--- | :--- |
| `meta.n_ctx` 比真实可用值大（例如多槽位共享上下文时每槽更小） | Basalt 当前配置 `max-running: 1`；用户手填可覆盖 | 多并发部署下可能偏大 |
| `meta` 是数组或 `null` | 先判断是对象再取值（T3） | 无 |
| 网关场景依旧报错上限 | 不在本轮，靠用户手填与 Magpie issue；手填后 D5 自动收紧输出 | 用户不知道要手填，会再次遇到溢出 |
| 极小窗口（如 4,096）下四分之一太少 | 用户可手填；预算仍为正，不会被直接拒绝 | 输出偏短 |
