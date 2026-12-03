# MCP v2 测试与验收标准（improve-1）

> 对应全局验收文档：[improve-3 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/04-test-and-acceptance.md)（T1–T4、T8–T12）。

## 1. 关键验证场景

- **图音跳过与其余资源的解码额度**。在已有的工具、资源和多消息提示用例中混合文字、图片、音频和其他 `blob`。覆盖直接图音块和声明为 `image/*`、`audio/*` 的资源，含 `image/svg+xml`。检查这些原件没有触发应用解码、写文件或进入附件元数据，正文和回放只在原位置保留简短提示，纯图音结果也能说明工具返回了图片或音频。验证其中没有原始数据或虚构的保存路径。用后续恰好能放下的文本或 PDF 验证图音不占额度，其余 `blob` 按单块 10 MiB、每次返回 32 MiB 处理。核对 PDF 的文件内容、实际路径和权限，以及提示消息中的文字顺序。
- **文本资源与 `structuredContent`**：文本 MIME `blob`（≤ 10 MiB）解码为 UTF-8；普通 `resource_link` 保留 URI、名称、描述和 MIME。若 URI 采用 `data:` 内联原件，只显示 `inline resource` 和其余描述字段。`structuredContent` 保留假值、两边都 ≤ 512 KiB 才做保守的结构比较，大块只比完整文本、统一进入 `output` 且不再向 SQLite metadata 重复写入大对象。用成功和失败旧记录验证共享投影只补正文缺少的值，普通回放与摘要的单条模型结果均 ≤ 64 KiB。
- **64 字符名、Schema 与排序边界**：两个有相同前缀的超长旧名在重开和重连后仍对应各自工具，顺序与短名回放正确，服务端收到相应原名与参数（≤ 64 字符原样保留）；真实 SDK 拒绝裸 `{}`，接受对象根和带 `oneOf` 的对象；排序后保留约束、数组顺序及 `__proto__` 键，兼容 DAG；反向延迟连接下 `getAllTools()` 确定性；重叠并行 `select_tools` 经 `scope` 写锁按批序串行执行且与历史恢复一致；catalog 统一码点序；`core-import-boundary.unit.test.ts` 零违规。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/mcp packages/ohbaby-agent/src/services/reminder`
