# 2. 优化方案与改动面

> 给后续实施会话的执行契约。基线：`main` 分支，提交 `e01313ec`。

## 2.1 方案总览

只做两处小改动，都不改变现有端点的识别结果：

1. **后端**：模型目录多认一个上下文字段 `max_model_len`。oMLX、vLLM 这类在标准 `/v1/models` 里用这个字段报上下文的引擎，从此能识别出真实上下文。
2. **前端**：端点连上了却没给上下文时，在 Web 设置页 Context window 输入框下方加一行小字，提示用户手动填写。LM Studio 这类标准接口里不报上下文的引擎，用户至少知道 1,000,000 只是兜底值。

推理档位、默认值、其他问题都维持现状，理由见 [00-discussion.md](00-discussion.md) §4。

```
GET /models 条目
  ├─ 命中前 7 个字段 ──────────────→ 识别值（现有端点走这里，不变）
  ├─ 只有 max_model_len ───────────→ 识别值（新增：oMLX、vLLM）
  └─ 都没有 → 默认 1,000,000 ─────→ 设置页显示一行小字提示（新增）
```

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| --- | --- | --- | --- | --- |
| `max_model_len` 放在哪 | 追加到 `CONTEXT_WINDOW_FIELDS` 末尾 | 只有前 7 个字段都没有时才会读到，现有端点的结果不变 | 放在前面：可能改变同时带多个字段的条目的结果 | 无 |
| 识别不到上下文时的默认值 | 保持 1,000,000 | 按地址区分会误伤 Magpie。偏大的问题留给下一批的"自定义压缩触发时机" | 本机地址默认 128K | 本地引擎在用户手填前，仍可能迟迟不压缩 |
| 提示放在哪 | Context window 输入框下方，一行小字 | 用户指定，就在要填的地方 | 弹窗、顶部横幅、新设置项 | 输入框在默认折叠的 More options 里，平时看不到 |
| More options 要不要因此自动展开 | 不展开 | 保持"很小的提示"，不改变现有布局行为 | 有提示时自动展开 | 用户要展开 More options 才能看到提示 |
| 提示的显示条件 | 端点连上了、目录里没给上下文、用户也没手填 | 只覆盖现在完全没有提示的情况；连接失败交给已有的 `contextNote` | 只要是默认值就显示 | 无 |
| 推理档位 | 维持现状 | 发送方式没问题；在本地引擎上纠正判定要么读专用接口，要么做手动声明，都违反原则 | 读专用接口、手动声明、本机跳过探测、看推理 token 数 | LM Studio 上会列出实际不起作用的档位 |

## 2.3 分阶段实施

两处改动互不依赖，在同一个阶段完成。

### Stage 1：补字段并加提示

**目标**：oMLX、vLLM 能识别出上下文；识别不到时用户能看到提示。

**改动 1：`packages/ohbaby-agent/src/config/llm/context-window-probe.ts`**

- 在 `CONTEXT_WINDOW_FIELDS` 末尾追加 `"max_model_len"`。
- 不改 `extractContextWindowTokens` 和其他逻辑。

**改动 2：`apps/ohbaby-web/src/ui/settings/ModelEditor.tsx`**

- 在 Context window 的 `FieldRow` 里，输入框后面加一行 `<p className="ohb-field-note">`，沿用已有样式类（`settings.css` 中的 `.ohb-field-note`），不给 `FieldRow` 加新属性。
- 显示条件（全部满足才显示）：
  1. 表单里的 Context window 为空，也就是用户没有手填；
  2. `contextEvidence` 存在，也就是正在编辑一个已保存的条目，并且 provider、model、baseUrl、协议都没改。新增模型或改了这四项时，还没探测过，不显示；
  3. `contextEvidence.detectedContextWindowTokens` 为 `undefined`；
  4. `contextEvidence.contextDiscovery.status` 不是 `"detecting"`；
  5. `detectionFailure(contextEvidence.contextDiscovery.reason)` 为 `undefined`。认证失败、限流等情况已经有 `contextNote` 提示，不重复。以下情况这一条也成立，会显示提示，都是预期行为：服务重启后 `reason` 为空；目录里找不到这个模型 id（`model-not-found`）。两种情况下 ohbaby 都没有从端点拿到上下文，提示的意思仍然成立。
- 文案（英文，和设置页其他文案一致）：`No context reported. Enter your server’s context window.`
- 实施时如果把条件抽成一个小函数，放在 `ModelEditor.tsx` 内部即可，不放进 SDK。

**完成定义（DoD）**

- 只带 `max_model_len` 的目录条目能识别出上下文，已有测试全部通过。
- 设置页按上面 5 个条件显示或隐藏提示，Web 测试覆盖显示和不显示两类场景。
- 用真实 oMLX 端点验证：Detect again 之后，占位符显示 `262,144 (detected)`。
- `pnpm` 的 lint、类型检查、相关单测和集成测试通过。

## 2.4 按包和目录的改动面

| 包或目录 | 新增 | 修改 | 删除 | 说明 |
| --- | --- | --- | --- | --- |
| `packages/ohbaby-agent/src/config/llm/` | — | `context-window-probe.ts` | — | 字段清单加一项 |
| `packages/ohbaby-agent/src/config/llm/__tests__/` | — | `context-window-probe.unit.test.ts` | — | 补用例 |
| `apps/ohbaby-web/src/ui/settings/` | — | `ModelEditor.tsx` | — | 加一行提示 |
| `apps/ohbaby-web/src/ui/settings/` | — | 现有 Web 测试文件之一（如 `model-numeric-input.integration.test.tsx`） | — | 补提示的显示和隐藏用例 |

不涉及 `ohbaby-sdk`、`ohbaby-cli`、`ohbaby-llm`、`ohbaby-server`。

## 2.5 接口、迁移与兼容

- 不改任何接口和数据结构，不需要迁移。
- 已保存的 oMLX 条目不会自动更新。保存编辑时，如果条目配置完整、改动有实质内容，并且上下文未知，会自动重探（`writer.ts` L462–475），用户也可以点 Detect again。
- 已经手填过上下文的条目不受影响，优先级仍然是：用户手填 > 目录识别 > 默认值。

## 2.6 风险与回滚

| 风险 | 可能性 | 应对 |
| --- | --- | --- |
| 某个现有端点的条目只带 `max_model_len`，而且值和实际不符 | 很低。Magpie 的云端条目都带 `context_length`，不会走到这一项 | 用户手填可以覆盖；回滚只需删掉这一项 |
| 提示误报：新增模型时也显示 | 已在条件 2 排除 | 04 有专门用例 |
| 和已有 `contextNote` 重复提示 | 已在条件 5 排除 | 04 有专门用例 |

两处改动都可以单独回滚，没有数据残留。

## 2.7 与 00 边界的对齐检查

| 00 的结论 | 02 的对应 |
| --- | --- |
| D1 补读 `max_model_len` | Stage 1 改动 1 |
| D2 默认值保持 1,000,000，只改 Web，一行小字 | Stage 1 改动 2，决策表 |
| 不读引擎专用接口 | 只改字段清单，不加请求 |
| 不按地址区分 | 显示条件里没有地址判断 |
| 推理档位维持现状 | 不改 `reasoning-active-probe.ts` |

## 2.8 不在本轮

| 项 | 去向 |
| --- | --- |
| 自定义压缩触发时机 | 下一批，用户已确认要做 |
| TUI `/connect` 的同类提示 | 以后可以补，`connect-panel.tsx` 同样用 `automaticTokenLimitText` 显示默认值 |
| 工具定义按需加载 | 以后单独开题 |
| Magpie 透传 oMLX 的上下文和档位 | 在 Magpie 那边做 |
| 推理档位、标题请求、缓存指标、输出上限、`X-oMLX-Request-ID` | 不做，理由见 00 §4 |

以上都不构成本议题的下一轮。自定义压缩触发时机是独立议题，另开 problem-list。
