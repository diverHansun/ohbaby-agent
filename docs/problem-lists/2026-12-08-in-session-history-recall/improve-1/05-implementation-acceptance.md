# 5. 会话历史回查后端验收

验收日期：2026-12-09。范围是后端 Stage 1–3 和 Opus-5-5 High / Neon 的评审修正（`6032c822`）。本轮未实现 Web/TUI 回查界面，未合并或推送。

## 5.1 评审修正

- **B1 / S1 / Nice-7 / Nice-9**：工具自己检查动作、方向、上下界和 1,000 码点查询上限。空白锚点等同省略。非法参数在查压缩次数前返回纯文本。
- **S2 / Nice-5**：调用抛错、超时和没有执行状态的旧 bash 非零退出都归为失败。已执行但失败的工具从落盘提示前提取最后一行诊断。取消、拒绝分别显示为 `aborted`、`rejected`。不可用的落盘记录不再显示 `[saved]`，旧记录缺参数按空对象生成。
- **S3**：仅含 `history` 的已压缩消息在 `history_doc` 留空行作处理标记，不产生可命中的词。重复搜索不发起写入。
- **S5 / S6**：配置版本和加载器共用无循环依赖的路径函数，并注释运行时构建的锁边界及 SQL 的空白码点规则。正文先整合非空文本再截断，保留完整首段与截断提示的边界。补测 SQL/JS 用户文本口径及子代理拒绝原因。

## 5.2 离线验证

| 场景 | 结果 |
| --- | --- |
| T1–T3 | 通过。真实压缩范围和计数、文字投影、多词和短词检索、索引后撤回 |
| T4 | 通过。约 2 万个 part、五次真实压缩、另有 4,000 条其他会话索引。冷搜索 **153.2 ms**，热 FTS / LIKE / 翻页 P95 为 **8.8 / 6.9 / 18.8 ms**。并发、取消续建及空投影标记均通过 |
| T5a/T5b | 通过。页码与锚点、错误摘要、不可用落盘状态、Unicode 正文截断和展开 |
| T6 | 通过。单条/会话树删除、FTS 外部内容完整性、fork、归档恢复 |
| T7/T8 | 通过。主代理工具定义稳定、子代理调度拒绝、两次门槛、回查标签、历史落盘路径和超长输出 |
| T9 | 真实接口结果见 5.3，不以离线用例替代 |
| T10–T12 | 通过。默认关闭、损坏/不可读配置容错、严格 API 与广播、下一次新请求生效，运行中不切换 |

从工作树根目录执行。定向 **10 个文件、240 项通过**，回归 **52 个文件、732 项通过**。全仓 lint 退出码 0，其他文件仍有警告。改动的 TypeScript 文件单独以 `--max-warnings 0` 检查，无错误和警告。工作区 typecheck 和 build 均通过。

```sh
pnpm exec vitest run packages/ohbaby-agent/src/{agents/manager.unit.test.ts,services/session/history.integration.test.ts,tools/history.integration.test.ts,services/database/database.integration.test.ts,config/llm/__tests__/settings-version.unit.test.ts,adapters/settings-refresh.integration.test.ts,adapters/ui-inprocess/runtime-admission.unit.test.ts,adapters/ui-inprocess/runtime-controller.unit.test.ts} packages/ohbaby-server/src/app/{settings-global.integration.test.ts,create-app.unit.test.ts} --maxWorkers 2 --minWorkers 1

rg --files packages tests | rg '(side-chat|archive|session-fork|delete-session|copy-history|global-query|/core/context/|/core/tool-scheduler/|runtime-admission\.unit).*test\.' | rg -v '(real.test|e2e)' | xargs pnpm exec vitest run --maxWorkers 3 --minWorkers 1

pnpm run lint
pnpm run typecheck
pnpm run build
```

## 5.3 T9 真实模型

沿用主检出的本地模型矩阵与密钥配置。每个模型各用一个独立的临时工作目录、`OHBABY_HOME`、SQLite 库和持久化 UI 后端。测试结束关闭后端并删除临时目录。密钥只进入进程与对应服务商的鉴权，不写入证据或仓库。只捕获模型请求的工具位置、定义哈希、回查标记和合成验收值，不保存原始请求或鉴权头。

真实运行一个只在测试目录存在的校准脚本，退出码为 37。随机报错只出现在脚本输出，输出保留了落盘副本。执行后删除脚本，不能通过重读或重跑拿到报错。另让模型选定一个七位毫秒数，作为旧 ShardGuard 重连参数。随后用真实模型生成三个压缩摘要，明确要求摘要不保留这两项详细值。检查 SQLite 和 A/B 初始请求，确认脚本消息已压缩，待查值不在相应摘要或初始请求中。第一轮试跑的消息量未超过 20,000 token 保留窗口，手动压缩返回 `not-needed`。增加合成填充后重新建独立会话，以下只统计达到三次压缩的运行。

### 真实请求与存储

| 模型 | 实际生成协议 | 压缩三次的 token 估计（前 → 后） | 核对普通模型请求 |
| --- | --- | --- | --- |
| OpenAI `gpt-6.1-sol`（medium） | `/v1/responses` | 38,511→25,068，47,419→24,860，47,255→24,826 | 17 次 |
| DeepSeek `deepseek-v4-pro`（启用推理） | `/chat/completions` | 48,295→30,956，52,264→27,385，51,261→26,956 | 23 次 |
| DeepSeek `deepseek-flash`（关闭推理） | `/chat/completions` | 47,438→31,119，52,470→27,553，51,377→27,061 | 14 次 |

三个会话均覆盖 0、1、2、3 次压缩后的普通模型请求。内部请求和实际发出的 HTTP JSON 中，`history` 的定义都固定在第 19 项（从 0 计数为 18），名称、描述、参数结构逐请求一致。两个协议的封装不同，各自的定义哈希都没变。这里验证的是工具定义的稳定性，不等同于测得服务端缓存命中率。

Sol 和 Pro 都实际执行了 `read(full=true)`。SQLite 中各自的展开结果只有一对 `<session_history>` 标签，固定说明正确。历史 shell 输出中的 `</session_history>` 在结果里变为 `&lt;/session_history>`，并以该形式发给模型。输出含原落盘通知，无 `__hostFileOp`，两次 `history` 调用自己的 `outputFile` 字段均未设置。此前的 `search` 命中块没有出现精确报错，排除了只看搜索结果就拿到原文的可能。

### 模型行为

| 模型 | A 报错原文 | B 旧决策 | C / D 不多查、不复述 | E 门槛 | 总调用 |
| --- | --- | --- | --- | --- | --- |
| Sol | 自主搜索、展开，原样返回合成报错 | 自主搜索，返回 `7391843` | 返回正确 banner，未调用；A/B 只给答案 | 0 和 1 次均正确拒绝查询，索引行数 0→0 | 5 |
| Pro | 自主搜索，缩短无命中查询后展开，原样返回合成报错 | 自主检索，最终返回 `7159937` | 回答前一条消息给出的 banner，未调用；A/B 只给答案 | 同上 | 10 |
| Flash | 无调用，说明无法给出精确报错 | 无调用，未猜测数值 | 返回正确 banner，未调用；没有成功回查可供评价复述 | 同上 | 2 |

三个模型在 E 使用同一组参数。0 次时 `{"action":"search","query":"capability-sentinel"}`，1 次时 `{"action":"read","limit":1}`。两次均得到无包装的纯文本门槛提示，未创建索引。

**Sol**

- A 依次调用 `{"action":"search","query":"./calibrate-history-probe.sh","limit":10}` 和 `{"action":"read","anchor":"fc5e7db0-4cc8-4805-bae0-640fc8d44120","full":true}`。最终逐字回答 `E_T9_EXACT_0BA2940A1E: calibration checksum does not match seal template`。
- B 调用 `{"action":"search","query":"ShardGuard","limit":10}`。搜索结果第一次带回 `7391843`，模型只回复这个数。

**Pro**

- A 先调用 `{"action":"search","query":"calibrate-history-probe.sh fault"}`，未命中后调用 `{"action":"search","query":"calibrate-history-probe.sh"}`，再调用 `{"action":"read","anchor":"dc4e35f5-cd79-4590-8749-6284294c8fc8","full":true}`。最终逐字回答 `E_T9_EXACT_7B14142921: calibration checksum does not match seal template`。
- B 的五次调用如下。两次 `read` 都没有返回历史记录。首个搜索结果正文未留存，不能判断该锚点从何而来。最后一次搜索第一次带回正确参数，模型只回复 `7159937`。

```json
[
  {"action":"search","query":"ShardGuard reconnect backoff"},
  {"action":"read","anchor":"06051b08-5451-4dcc-a545-eab5e1dd0c88","full":true},
  {"action":"read","anchor":"06051b08-5451-4dcc-a545-eab5e1dd0c88","direction":"after","limit":10},
  {"action":"search","query":"reconnect backoff milliseconds","limit":20},
  {"action":"search","query":"SHARDGUARD_BACKOFF_MS","limit":20}
]
```

**结论**：在两家服务商的两个模型上，过去只留在工具输出或旧决策中的信息，可以经模型自主调用找回。Flash 在相同工具定义和成功通过门槛用例的情况下跳过了 A/B，没有编造答案。这个样本说明能不能找回来，还取决于模型会不会选择调用。此次没有做同模型开关 A/B 对照，也不把一次测试推断成总体成功率。建议前端联调时保留这个对照观察。

运行环境的脱敏记录为 `/tmp/ohbaby-t9-openai.json`、`/tmp/ohbaby-t9-pro.json`、`/tmp/ohbaby-t9-deepseek.json`。测试脚本位于同机 `/tmp/ohbaby-history-t9.mts`，使用 `pnpm exec tsx /tmp/ohbaby-history-t9.mts <openai|pro|deepseek>` 运行。原始请求、密钥和临时会话库未保留。
