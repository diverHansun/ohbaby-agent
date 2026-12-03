# improve-3 参考项目：MCP 输出、容量限制和工具排序

---

## 3.1 借鉴来源

| 项目 | 本地路径 | 调研范围 |
|---|---|---|
| `opencode` | `/Users/hansun025/Projects/code-cli/opencode` | `packages/core/src/tool/mcp.ts`、`packages/core/src/tool-output.ts`、`packages/core/src/tool.ts`、`packages/core/src/mcp/index.ts` |
| `kimi-code` | `/Users/hansun025/Projects/code-cli/kimi-code` | `packages/agent-core-v2/src/agent/mcp/output.ts`、`packages/agent-core-v2/src/agent/toolResultTruncation/toolResultTruncationService.ts`、`packages/agent-core-v2/src/agent/media/mediaRef.ts` |
| `ZCode` | `/Users/hansun025/Projects/code-cli/ZCode` | `apps/zcode-cli/packages/core/src/mcp/{index,image-normalization}.ts`、`apps/zcode-cli/packages/core/src/tool/provider-visible-order.ts`、`apps/zcode-cli/packages/core/src/runtime/helpers/tool-result-media-persistence.ts` |
| `deepseek-harness`（`dsh`） | `/Users/hansun025/Projects/code-cli/deepseek-harness` | `packages/spill/spill-policy/src/index.ts`、`packages/mcp/mcp-client/src/tools.ts`、`packages/core/system-prompt/src/index.ts` |
| `pi` | `/Users/hansun025/Projects/code-cli/pi` | `packages/mcp/src/{output-limit,model-content}.ts`、`packages/coding-agent/src/utils/output-files.ts`、`packages/coding-agent/src/core/agent-session.ts` |

---

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | `ohbaby-agent` 取舍 |
|---|---|---|---|
| `kimi-code` / `ZCode` | Kimi 对单个内联媒体块按 URL 长度设约 10 MiB 阈值，原件可能已解码、保存。ZCode 对单张图片按 base64 文本的 UTF-8 字节设 200 KiB 内联阈值，超限时可压缩或保存；另有每个模型请求 40 MiB 的编码媒体总预算。 | 内联阈值和资源解码预算适用于不同环节 | ohbaby 当前按类型或 MIME 直接跳过图音原件；原位置给简短提示。只有仍需解码的资源使用 10/32 MiB 预算。 |
| `opencode` / `pi` | 两者都把文本 MIME 的 `blob` 解为 UTF-8。Pi 可用 `saveOutput` 回调保存其他非图片二进制资源。见 `opencode/packages/core/src/tool/mcp.ts:158` 和 `pi/packages/mcp/src/model-content.ts:47`。 | MCP 的一个结果里可以同时有可读文本和供用户获取的文件 | ohbaby 保留文本，PDF 等非图音二进制资源写入会话目录并返回路径。 |
| `kimi-code` | `packages/agent-core-v2/src/agent/mcp/output.ts` 对比文本块和 `structuredContent`。存在独有值时把它放入 `<mcp-result-extras>`。 | 模型可以同时读到文字说明和独有的结构化结果 | ohbaby 新调用在正文保留一份，旧记录走共享投影，二者使用同一字节预算 |
| `dsh` / `kimi-code` / `opencode` | **统一出口兜底安全网 + 自管工具豁免**：`dsh`（`spill-policy` 豁免 `read`）、`kimi-code`（50k 封顶豁免 `Read`）、`opencode`（`ToolOutput.truncate` 跳过已设 `metadata.truncated` 的 `shell`/`read`/`grep`/`glob`） | 用极少代码一次罩住所有 MCP、skill、`agent` 与未来扩展工具，同时不误伤自带分页工具 | **Adopt + Adapt**：在 `scheduler.ts` `runTool` 设 64 KiB 安全网（已有 `outputFile` 时复用文件，模型端的完整预览仍按同一预算计量），并同步护住 `error` 分支堵死 `McpToolExecutionError` |
| `dsh` / `pi` | `deepseek-harness/packages/mcp/mcp-client/src/tools.ts` 与 `pi/packages/mcp/src/naming.ts` 用服务名和工具原名计算长名后缀。dsh 保留原名用于派发。 | ohbaby 的旧完整编码已包含这两个名字，旧会话中可直接读取 | 用完整旧名计算后缀，注册、恢复和回放共用，实际派发仍用服务端原名 |
| 工具参数 Schema | dsh 在 MCP 注册时传入原 `inputSchema`。Kimi 通用 Anthropic 适配器直接传 `tool.parameters`。ZCode 在 MCP 接入时补对象根和缺失的 `properties`，保留组合条件。Pi 在普通 Anthropic Messages 请求里单独构造根对象，保留属性、必填项和引用定义，省去顶层组合条件。 | 这些实现处理的层次和端点不同，无法支持“三个 Provider 都要删组合条件”的原判断 | 已确认通用层保留约束，端点差异由相应适配器处理。源码见 `deepseek-harness/packages/mcp/mcp-client/src/tools.ts:180`、`kimi-code/packages/core/src/llm/builtin/protocol/anthropic/lower.ts:283`、`ZCode/apps/zcode-cli/packages/adapters/src/mcp/descriptor.ts:63` 和 `pi/packages/ai/src/api/anthropic-messages.ts:1913`。 |
| `dsh` / `opencode` / `ZCode` / `pi` | **locale 无关确定性排序 + 尾部追加稳定**：`dsh` 与 `opencode` 用纯码点序（`a < b ? -1 : a > b ? 1 : 0`）避免 OS locale 漂移；`ZCode` 把 MCP 隔离在工具表尾部防扰动内置前缀；`pi` 坚持已加载工具 append-only 顺序 | 消除 `ohbaby` `McpManager` 连接竞态、`localeCompare` 混用、并行 `select_tools` 乱序与 `inputSchema` 键序漂移 | **Adopt**：保留 `ohbaby` 既有的「尾部首次加载序」结构，用调度器原生 per-scope `write` 锁串行 `select_tools`，把底层 `getAllTools`、`inputSchema` 键序与 catalog 全部统一到 `compareCodeUnits` |

---

## 3.3 明确不借鉴

- **`opencode` 全局 7 天定时清理目录 `${global.data}/tool-output/`**：`ohbaby-agent` 已有按会话生命周期绑定的 `sessions/<ownerId>/tool-results/`（删会话即清理），无需另起全局定时清扫任务。
- **`dsh` / `opencode` / `pi` / `kimi-code` 的协议级 `tool_addition` / `DeferredToolPlaceholder` 动态增删工具**：依赖各厂商私有/beta 协议头，当前 `ohbaby` 的 `select_tools` 方案已足够简洁可控。

---

## 3.4 对 02 方案的影响

- `02` Stage 1 的单块 10 MiB、每次 MCP 返回 32 MiB 是 ohbaby 对应用解码的限制，覆盖三个入口中需要解码的资源。Kimi 的处理顺序可见 `packages/agent-core-v2/src/agent/mcp/output.ts:156`、`:213`、`:235`。ZCode 的两种阈值分别见 `apps/zcode-cli/packages/core/src/mcp/image-normalization.ts:123` 和 `apps/zcode-cli/packages/core/src/runtime/helpers/media-budget.ts:26`。
- `02` Stage 2 沿用参考项目的统一出口和分页习惯。ohbaby 对成功与失败共用 64 KiB 完整模型结果预算，已有文件只省去二次写盘。
- `02` Stage 3 的 `compareCodeUnits` 与 `inputSchema` 递归排序吸收 `dsh`/`opencode` 的 locale 无关性，同时保留 `ohbaby` 与 `pi` 一致的尾部 append-only 加载序。
