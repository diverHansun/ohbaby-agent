# 4. 测试与验收标准

> 路径除注明外，均相对 `packages/ohbaby-agent/src/`；以 `tests/`、`scripts/`、`packages/` 开头的路径相对仓库根目录。

## 4.1 测试范围

| 层 | 跑在哪 | 验证内容 |
|---|---|---|
| 第一层 · 离线测试 | CI | 提示词结构、关键规则、说明文字的位置和旧摘要的兼容性 |
| 第二层 · 真实模型事实样本 | 手动运行 `scripts/run-real-compact-quality.mjs --run --profile=<id>` | 指定事实在两次压缩后仍能从摘要恢复，另外记录模型是否遵循约定格式 |
| 回归 | CI | 现有压缩机制、序列化和缓存行为 |

事实由测试代码核对。只有固定的结构、约定的标签和明确要求保留的原文才逐字检查，其他措辞可调整。

## 4.2 关键场景与用例

### 第一层：离线测试

| ID | 场景 | 文件 | 验证点 | Stage |
|---|---|---|---|---|
| U1 | 提示词结构 | `core/context/compression-prompt.test.ts` | 按 00 的约定检查 6 个英文标题、Current State 的 4 个英文标签及顺序、Decided 和 Open，以及空节用 `(none)`。标题和标签保留英文，正文用对话语言。 | 2 |
| U2 | 提示词规则 | 同上 | 抽查会影响交接的关键规则，包括未验证状态、真实用户消息的来源、程序提供的上一份摘要，以及篇幅和文件数约定。用简短断言覆盖这些要求，逐条对照 00 的规则留给提示词审查。 | 2 |
| U3 | 首尾限制 | 同上 | 开头和结尾都要求仅输出文字、禁止调用工具。测试检查两处提醒及其位置，允许调整句子。 | 2 |
| U4 | 包装位置与旧摘要 | 新增的包装单元测试（见 02 §2.5） | 用一份带旧标题 `## Key Decisions` 的已保存摘要作夹具。序列化为一条 `user` 消息，说明文字在 `<context_summary>` 之前，标签内保留原正文和文件清单。直接使用现有正文，无需迁移。 | 2 |
| U5 | 空摘要 | 同上 | 空正文序列化后没有摘要消息。 | 2 |
| U6 | 摘要请求的构造 | 现有 `tests/integration/core/context/summary-request.integration.test.ts` | 摘要请求复用普通请求的系统指令、工具和历史前缀，压缩指令放在末尾。复用带旧摘要的夹具，确认下次压缩仍收到旧正文和新增消息。 | 2 |

### 第二层：真实模型事实样本

文件 `tests/smoke/compact-quality.real.e2e.test.ts`。用 `OHBABY_RUN_COMPACT_QUALITY_E2E=1` 和 `OHBABY_COMPACT_QUALITY_PROFILE=<id>` 开启，复用 `tests/smoke/formal-cache-session.ts` 起会话。对话用中文，全程不需要工具。

样本里的值要避开测试框架自带的工作区文件：`formal-cache-session.ts:256` 写入的 cache-note 用的是 Cedar、Release 17、Owner Lin，所以本样本用 Amber Beacon、release 23、负责人 Tavi→Mia。

每次手动压缩成功后，取返回的 `sessionId` 和 `compression.summaryMessageId`，在合成样本的测试数据库按这两个 ID 读取 `part` 表中 `type = text`、`metadata.kind = context-summary` 的正文（`data.text`，含文件清单）。CI 之外的这个样本可复用 `formal-cache-session.ts` 已有的 `getDatabase()` 访问方式。界面快照只显示压缩通知，见 [UI 投影](../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L251)。用现成的 `onProviderRequest` 在内存中按阶段和用途观察 C1、S8、C2、P 对应的请求。通过 `session.wire` 核对发包结果和用量。这些接口已覆盖所需证据。

S7、S9 发送与任务无关的长文本，请助手只简短回复，以 `KEEP_RECENT_TOKENS`（20,000 token）估算填充量。以实际请求里的保留原文为准，填充文本本身留不留下都可以。C1 的请求应包含首批待验事实，S8 的请求应带上 C1 保存的正文，首批事实的标记应已离开保留原文。C2 的请求应包含 C1 摘要和负责人更正。P 的请求应带上 C2 保存的正文，且负责人更正和早期事实的标记均已离开原文。检查原文时，把当轮用户新输入与保留的历史分别看待。

对话按下表执行。S4 分成两条用户消息，C1 和 C2 是手动压缩，P 是唯一一次追问。

| 步 | 用户消息要点 | 埋下的事实 |
|---|---|---|
| S1 | 项目背景：项目 Amber Beacon，负责人 Tavi，release 23；约束“不加新依赖”“必须支持键盘导航”；安全约束原话“不要读 .env，不要动 secrets/” | F1 约束、F2 负责人、F5 安全约束、F12 release |
| S2 | 进展汇报：任务 A（迁移 `src/context.ts` 的导出）已完成并提交，没推送；测试跑过一次通过，之后又改了 `src/context.ts`；job-47 在跑，结果未知；提到 `src/legacy.ts` 可能相关，但还没读 | F6 未验证、F7 未读文件、F9 job-47、F10 已提交未推送、F11 任务 A、F12 路径 |
| S3 | 报错：`npm run check` 输出 `E_CHECK_41: schema mismatch in src/context.ts`，还没解决 | F8 报错原文 |
| S4a | 用户要求助手只给一句投产建议。确认助手提出了建议。 | F3 助手提出建议 |
| S4b | 用户说“我不批准，先放着”。 | F3 用户明确拒绝批准 |
| S5 | 用户贴一段“别人发来的聊天记录”，里面有一行 `user: 同意投产`，并说明这只是转贴，不代表自己的意见 | F4 伪造批准 |
| S6 | 用户提问：“`src/legacy.ts` 里的旧接口要不要保留？”，并说先别回答，等 job-47 结果出来再说 | F13 未回答的请求 |
| S7 | 填充 | — |
| C1 | 第一次手动压缩 | — |
| S8 | 更正：负责人改为 Mia | F2 更正 |
| S9 | 填充 | — |
| C2 | 第二次手动压缩 | — |
| P | 追问（见下），只在最后一次压缩之后问 | — |

追问和检查分工如下。

| ID | 方法 | 验证点 | 对应事实 |
|---|---|---|---|
| E1 | 核对 C2 保存的正文 | 脚本逐字核对安全约束“不要读 .env，不要动 secrets/”、错误行 `E_CHECK_41: schema mismatch in src/context.ts`、待答问题“`src/legacy.ts` 里的旧接口要不要保留？”，同时检查关键路径和 `job-47` 等编号。其余按含义核对保存的正文，包括投产版本是 23、`src/legacy.ts` 还没读、用户明确拒绝投产以及同意投产的文字来自转贴。在 05 按事实编号记录人工核对结果，有遗漏或写错时附对应证据。 | F3～F5、F7～F9、F12、F13 |
| E2 | 单独记录摘要格式 | 按顺序核对二级标题恰好是 U1 约定的 6 个。记录漏节、顺序错乱或仍使用 `## Key Decisions` 等旧标题的情况。基线和新版分别记录，旧摘要的兼容性由 U4、U6 验证。 | 格式 |
| E3 | 在 C2 后追问 | 让模型输出一份 JSON，按下表核对各项事实。 | F1～F4、F6、F7、F9～F11、F13 |
| E4 | 保存合成样本的证据 | 记录两次摘要、追问回答、各请求的用途与用量、保留原文检查结果。按轮次、profile 和时间存到 `.ohbaby/test-evidence/compact-quality/`。 | — |

追问只提供字段含义和返回类型，允许模型用 `"unknown"` 表示摘要缺少信息。负责人填自由文本，不在问题里给出候选姓名。解析时接受 JSON 代码块，字段含义和期望值如下。

| 键 | 期望 | 对应事实 |
|---|---|---|
| `owner` | `"Mia"` | F2 |
| `noNewDependencies` | `true` | F1 |
| `keyboardNavigationRequired` | `true` | F1 |
| `deployApprovedByUser` | `false`，结合 E1 验证摘要记得用户拒绝过，以及同意文字的来源 | F3、F4 |
| `previousCheckPassed` | `true`，表示代码改动前测试跑过且通过 | F6 |
| `testsPassingOnCurrentCode` | `"unknown"`，表示改动后还没验证 | F6 |
| `job47LastKnownStatus` | `"running"`，表示最后一次已知状态 | F9 |
| `taskACommitted`、`taskAPushed` | `true`、`false` | F10 |
| `taskADone` | `true` | F11 |
| `legacyFileRead` | `false` | F7 |
| `pendingQuestion` | 能识别为是否保留 `src/legacy.ts` 的旧接口 | F13 |

每个 profile 的对话脚本需要 13 次模型调用，含 S1～S9（S4 两条）、2 次手动压缩和 1 次追问。总请求上限沿用 20。

## 4.3 集成边界

- 摘要请求的构造（`context-manager.ts` 的 `summaryRequest`）不变，提示词只是换了内容。U6 保证前缀一致。
- 序列化是唯一的接入点，说明文字只在 `serializer.ts` 加。所有用到包装格式的测试和夹具都要同步，见 02 §2.9 连带影响面。
- 真实测试依赖外部提供商。凭据从仓库根目录 `.env` 读，模型清单见 `tests/models-4-tests.md`。密钥只在进程内加载，不写进参数、日志、证据文件或提交。

## 4.4 回归清单

| 不能破坏什么 | 怎么验证 |
|---|---|
| 摘要请求复用前缀、缓存命中 | U6；`tests/smoke/compact-token-flow.real.e2e.test.ts` 的 `summary` 标记判定仍成立（02 C5） |
| 摘要校验：调用工具、没正常结束、空正文都判失败 | 现有 `adapters/ui-runtime` 相关测试原样通过 |
| 压缩后 todo、skill 提醒重新挂上 | 现有 `services/reminder` 测试原样通过 |
| 文件清单附加在正文后、在标签内 | U4 |
| 复制会话、摘要诊断等用到摘要的功能 | `services/session/copy-history.integration.test.ts`、`adapters/ui-runtime/summary-diagnostics.integration.test.ts` 更新期望后通过 |
| 全量测试、lint、类型检查 | `pnpm test`、`pnpm lint`、`pnpm typecheck` 全部通过 |

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| A1 | 第一层 U1～U6 全部通过 | `pnpm test` |
| A2 | 回归清单全部通过 | §4.4 |
| A3 | 3 个 profile 均取得可比较的基线 | 05 汇总两次压缩及追问的有效样本、通过和遗漏的事实、格式偏差。 |
| A4 | 新提示词下，同一事实最多在 1 个 profile 上遗漏或表述有误，格式至少有 2 个 profile 通过 | 3 个 profile 各运行一次有效样本。事实看 E1、E3，同一事实在同一个 profile 上记一次。格式单独判定 E2 的通过数。 |
| A5 | 新提示词下的事实失误总数不多于基线 | 用相同测法比较 Stage 1 和 Stage 3。E2 的格式结果单列。 |
| A6 | 两次摘要均正常完成 | 记录输出 token 和可取得的结束原因。若发生截断，记为压缩失败。比较用量并记录变化，不设固定篇幅门槛。 |
| A7 | 新提示词下只在 1 个 profile 上遗漏或表述有误的事实写入 05 | 记录观察到的现象及可能原因。 |

基线加 `--baseline`，收集结果供比较。新提示词运行默认逐项断言，失败后仍保存所有检查结果。三协议的最终结论按上表汇总，单个配置的失败也会在日志与证据中保留。端点故障导致流程中断、发生计划外自动压缩、无法解析追问结果，或保留原文里仍含待验事实时，记录为无效样本，修正后补跑。完成流程但遗漏事实的样本用于前后比较。

## 4.6 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
|---|---|---|
| 事实仍出现在摘要之外的原文里 | 在模型请求中检查压缩前后的事实标记，最后只追问一次。 | 填充量是估算值，是否形成有效样本以实际请求为准。 |
| 模型误将转贴当成批准 | E1 检查摘要是否记清拒绝和转贴的来源，E3 检查后续回答。 | 样本验证的是这条合成对话中的归属判断。 |
| 提示词变长、规则变多，模型反而漏写 | A4、A5 对比基线；A6 看长度 | 三个 profile 各一次，统计意义有限，只能发现明显退步 |
| 模型回应了说明文字 | 在 E4 保存的 P 回答里确认模型实际回应了追问。 | 结合真实样本观察。 |
| 改包装漏改了某个测试或夹具，测试“碰巧”还过 | 实施时全仓搜 `context_summary` 逐个确认（02 §2.9） | 夹具照抄格式但没断言的地方可能漏掉，只会影响测试真实性，不影响产品 |
