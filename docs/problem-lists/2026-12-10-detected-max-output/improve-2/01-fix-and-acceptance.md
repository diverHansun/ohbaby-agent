# 修复与验收（improve-2）

## 1. 修复范围

`context-window-probe.ts` 只改 `extractMaxOutputTokens` 的字段回退顺序，沿用原有的正整数校验。上下文解析、模型 ID 精确匹配、默认最大输出公式和探测值的存储规则都不变。字段优先级见[方案 A](./00-discussion.md#3-已确认方案-a)。

- `context-window-probe.unit.test.ts` 检查三种协议的字段优先级、无效值跳过和数字字符串，覆盖 ZenMux 和 Magpie 的目录字段组合。仍要求忽略嵌套输出字段，也不能把 `max_tokens` 当作上下文。
- `detected-max-output.integration.test.ts` 用两种网关的字段名验证同一条链路：从探测写入 `detectedMaxOutputTokens`，到普通请求和压缩摘要实际使用该上限。原有的 Anthropic 固定思考预算边界不变。

## 2. 2026-12-11 本地验证

| 命令 | 结果 |
| :--- | :--- |
| `pnpm install --frozen-lockfile` | 退出码 0，锁文件未变 |
| `pnpm build` | 退出码 0，Server 提示未使用导入，Web 提示部分构建产物超过 500 kB |
| `pnpm run typecheck` | 退出码 0 |
| `pnpm run lint` | 退出码 0，0 个错误、331 个警告 |
| `pnpm exec eslint packages/ohbaby-agent/src/config/llm/context-window-probe.ts packages/ohbaby-agent/src/config/llm/__tests__/context-window-probe.unit.test.ts tests/integration/core/context/detected-max-output.integration.test.ts --max-warnings 0` | 退出码 0，改动的 TypeScript 文件无警告 |
| `pnpm exec prettier --check packages/ohbaby-agent/src/config/llm/context-window-probe.ts packages/ohbaby-agent/src/config/llm/__tests__/context-window-probe.unit.test.ts tests/integration/core/context/detected-max-output.integration.test.ts` | 退出码 0，改动的 TypeScript 文件通过格式检查 |
| `env -u CODEX_HOME pnpm exec vitest run packages/ohbaby-agent/src/config/llm/__tests__/context-window-probe.unit.test.ts tests/integration/core/context/detected-max-output.integration.test.ts`（改代码前） | 32 条通过、22 条按预期失败。失败均因为相关字段的输出上限没有读出 |
| `env -u CODEX_HOME pnpm exec vitest run packages/ohbaby-agent/src/config/llm packages/ohbaby-agent/src/core/context tests/integration/core/context`（修复后） | 62 个文件、787 条通过。真实外网套件 1 个文件、2 条跳过。探测单测 51 条和指定集成测试 3 条全部通过 |
| `env -u CODEX_HOME pnpm exec vitest run packages/ohbaby-sdk/src/contract/connect-model.contract.test.ts packages/ohbaby-server/src/app/create-app.unit.test.ts packages/ohbaby-cli/src/tui/components/dialog/connect-panel.unit.test.tsx tests/unit/core/context tests/contract/core/context` | 6 个文件、244 条通过 |

## 3. Opus 5.5 代码评审

Claude Opus 5.5（high）完成只读评审，结论为 **APPROVE**，无阻塞项。按评审建议把忽略嵌套字段拆成独立测试，补齐 Anthropic 数字字符串、非法值和三个字段均无效的用例，并校正首轮状态和 Magpie 实测表述。生产代码不再调整。

评审收尾后重跑 `pnpm build`、改动的 TypeScript 文件的 ESLint（`--max-warnings 0`）及 Prettier 检查，均退出 0。以下定向测试含新增的 4 条 Anthropic 用例和 Settings 集成测试，63 个文件、810 条通过，真实推理套件 1 个文件、2 条跳过。指定探测单测 55/55，输出上限集成测试 3/3，Settings 集成测试 19/19。

```sh
env -u CODEX_HOME -u OHBABY_COMPACT_REAL_E2E pnpm exec vitest run packages/ohbaby-agent/src/config/llm packages/ohbaby-agent/src/core/context tests/integration/core/context packages/ohbaby-server/src/app/settings-global.integration.test.ts
```

## 4. 2026-12-11 真实 Settings 端到端验收

模型清单来自主工作区的 `tests/models-4-tests.md`。从本 worktree 最新的 `dist/` 启动隔离 daemon，用临时模型条目调用 `POST /v1/settings/models/probe`。请求走实际的 `startModelEntryDiscovery` 和 `probeContextWindow`，向上游请求真实 `/models`，然后用 `GET /v1/settings/models` 读取设置页会收到的数据，并与临时模型文件核对。22 个条目的 Settings POST 和 GET 均为 HTTP 200，探测值与持久化数据一致。

本次只验收元数据探测和 Settings 往返。临时条目设置了独立的推理能力，确认没有向上游发送推理请求。凭证只在运行进程内使用，日志仅记录白名单字段、状态码和探测结果。两份原始 `.env` 和 `~/.ohbaby/model.json` 在测试前后按字节核对，均未修改。

### 修复前后对照

下表的「修复前」用基线 `e3f0b227` 的解析函数重放同一批真实目录数据。「修复后」来自实际 Settings 响应。上下文窗口解析没有改动。

| 模型与协议 | 修复前探测输出 | 修复后探测输出 | 生效输出（修复前 → 修复后） |
| :--- | ---: | ---: | :--- |
| Magpie `auto/claude-opus-5-5`，Anthropic | — | 128,000 | 32,768 → 32,768 |
| ZenMux `deepseek/deepseek-v4.1-flash`，Chat | — | 384,000 | 32,768 → 32,768 |
| ZenMux `deepseek/deepseek-v4.1-flash`，Responses | — | 384,000 | 32,768 → 32,768 |
| ZenMux `openai/gpt-5.6-luna`，Responses | — | 128,000 | 32,768 → 32,768 |
| ZenMux `deepseek/deepseek-v3.2`，Chat | — | 8,000 | 32,000 → 8,000 |

`deepseek/deepseek-v3.2` 的窗口为 128,000。修复前按窗口的四分之一取 32,000，修复后由目录声明的 8,000 压低生效输出上限。其余四项虽然读到了此前漏掉的值，但仍受 32,768 的默认上限约束。

### 完整数据

Chat 对应 `openai-compatible`，Responses 对应 `openai-responses`。状态列的 HTTP 状态来自上游目录，不是本地 Settings 路由。原始字段只列上下文和输出相关字段。`{}` 表示目录里精确匹配了该模型，但没有相关字段。「—」表示没拿到匹配行或该探测值未设置。

| 提供方 | 模型 | 协议 | 目录原始字段 | `detectedContextWindowTokens` | `detectedMaxOutputTokens` | `effectiveContextWindowTokens` | `effectiveMaxOutputTokens` | 上游 HTTP / 状态或原因 |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| Magpie | `auto/claude-opus-5-5` | Anthropic | `context_length=1000000`, `context_window=1000000`, `max_input_tokens=1000000`, `max_output_tokens=128000` | 1,000,000 | 128,000 | 1,000,000 | 32,768 | 200 / `identified` |
| Magpie | `auto/gemini-4-carbon` | Chat | `context_length=1048576`, `context_window=1048576`, `max_input_tokens=1048576`, `max_output_tokens=262144` | 1,048,576 | 262,144 | 1,048,576 | 32,768 | 200 / `identified` |
| Magpie | `auto/gpt-6.2-astra` | Responses | `context_length=922000`, `context_window=922000`, `max_input_tokens=922000`, `max_output_tokens=128000` | 922,000 | 128,000 | 922,000 | 32,768 | 200 / `identified` |
| ZenMux | `deepseek/deepseek-v4.1-flash` | Chat | `context_length=1000000`, `max_tokens=384000` | 1,000,000 | 384,000 | 1,000,000 | 32,768 | 200 / `identified` |
| ZenMux | `deepseek/deepseek-v4.1-flash` | Responses | `context_length=1000000`, `max_tokens=384000` | 1,000,000 | 384,000 | 1,000,000 | 32,768 | 200 / `identified` |
| ZenMux | `deepseek/deepseek-v4.1-flash` | Anthropic | `context_length=1000000`, `max_tokens=384000` | 1,000,000 | 384,000 | 1,000,000 | 32,768 | 200 / `identified` |
| ZenMux | `openai/gpt-5.6-luna` | Responses | `context_length=1050000`, `max_tokens=128000` | 1,050,000 | 128,000 | 1,050,000 | 32,768 | 200 / `identified` |
| ZenMux | `anthropic/claude-sonnet-5` | Anthropic | `context_length=1000000`, `max_tokens=64000` | 1,000,000 | 64,000 | 1,000,000 | 32,768 | 200 / `identified` |
| ZenMux | `deepseek-v4.1-flash`（短 ID） | Chat | — | — | — | 1,000,000 | 32,768 | 200 / `unknown: model-not-found` |
| ZenMux | `deepseek/deepseek-v3.2` | Chat | `context_length=128000`, `max_tokens=8000` | 128,000 | 8,000 | 128,000 | 8,000 | 200 / `identified` |
| OpenAI | `gpt-6.1-terra` | Responses | `{}` | — | — | 1,000,000 | 32,768 | 200 / `unknown: missing-fields` |
| OpenAI | `gpt-6.1-sol` | Responses | `{}` | — | — | 1,000,000 | 32,768 | 200 / `unknown: missing-fields` |
| OpenAI | `gpt-6-astra` | Responses | `{}` | — | — | 1,000,000 | 32,768 | 200 / `unknown: missing-fields` |
| DeepSeek | `deepseek-flash` | Chat | `context_window=1048576`, `max_output_tokens=393216` | 1,048,576 | 393,216 | 1,048,576 | 32,768 | 200 / `identified` |
| DeepSeek | `deepseek-flash` | Responses | `context_window=1048576`, `max_output_tokens=393216` | 1,048,576 | 393,216 | 1,048,576 | 32,768 | 200 / `identified` |
| DeepSeek | `deepseek-flash` | Anthropic | — | — | — | 1,000,000 | 32,768 | 404 / `unknown: http-error` |
| DeepSeek | `deepseek-v4-pro` | Chat | `context_window=1048576`, `max_output_tokens=393216` | 1,048,576 | 393,216 | 1,048,576 | 32,768 | 200 / `identified` |
| DeepSeek | `deepseek-v4-pro` | Responses | `context_window=1048576`, `max_output_tokens=393216` | 1,048,576 | 393,216 | 1,048,576 | 32,768 | 200 / `identified` |
| DeepSeek | `deepseek-v4-pro` | Anthropic | — | — | — | 1,000,000 | 32,768 | 404 / `unknown: http-error` |
| DashScope | `qwen3.8-flash` | Chat | `{}` | — | — | 1,000,000 | 32,768 | 200 / `unknown: missing-fields` |
| DashScope | `qwen3.8-flash` | Anthropic | — | — | — | 1,000,000 | 32,768 | 404 / `unknown: http-error` |
| 智谱 | `glm-5.3-flash` | Chat | `{}` | — | — | 1,000,000 | 32,768 | 200 / `unknown: missing-fields` |

两类未识别结果需要区分。OpenAI、DashScope Chat 和智谱的目录有该模型，但不报告本次探测读取的字段。DeepSeek 的 `/anthropic/v1/models` 与 DashScope 的 `/apps/anthropic/v1/models` 实测返回 404，无法从这些目录探测上限。这里的 404 不代表相应的消息生成接口不可用。[DeepSeek Anthropic 接口文档](https://api-docs.deepseek.com/guides/anthropic_api/)、[DashScope 端点文档](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/base-url)

## 5. Web 内置浏览器视觉验收

2026-12-11 使用本 worktree 最新构建产物（`packages/ohbaby-cli/dist/bin.js` 与 `apps/ohbaby-web/dist`），在隔离的临时 `OHBABY_HOME`（未触碰 `~/.ohbaby/model.json`）启动本地 Web 服务，并在 Orca 内置浏览器中实际操作 Settings → Models 编辑器，逐项核对界面占位文字、截图与隔离落盘数据（全程浏览器控制台 0 报错）：

| 场景 | 浏览器交互方式 | 界面 Context window | 界面 Max output | 隔离 `model.json` 落盘探测值 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Magpie `auto/claude-opus-5-5`（Anthropic） | 点击 `Detect again` | `1,000,000 (detected)` | `32,768 (default)` | `detectedContextWindowTokens: 1000000`，`detectedMaxOutputTokens: 128000` | 通过 |
| ZenMux `deepseek/deepseek-v3.2`（OpenAI-compatible） | 点击 `Detect again` | `128,000 (detected)` | `8,000 (detected)` | `detectedContextWindowTokens: 128000`，`detectedMaxOutputTokens: 8000` | 通过 |
| ZenMux `deepseek/deepseek-v4.1-flash`（OpenAI-compatible） | 点击 `Detect again` | `1,000,000 (detected)` | `32,768 (default)` | `detectedContextWindowTokens: 1000000`，`detectedMaxOutputTokens: 384000` | 通过 |
| ZenMux `deepseek-v4.1-flash`（短 ID，OpenAI-compatible） | 点击 `Detect again` | `1,000,000 (default)` + `No context reported` | `32,768 (default)` | 未写入 | 符合预期 |
| ZenMux 短 ID 改为 `openai/gpt-5.6-luna`（OpenAI Responses） | 改模型名与协议后直接点击 `Save`（不点 `Detect again`） | `1,050,000 (detected)` | `32,768 (default)` | `detectedContextWindowTokens: 1050000`，`detectedMaxOutputTokens: 128000` | 通过（静默探测生效） |

验收完成后已关闭临时浏览器标签、停止临时 daemon 并清理临时目录。
