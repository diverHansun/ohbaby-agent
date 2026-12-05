# 3. 优秀项目借鉴

## 3.1 借鉴来源

| 项目 | 路径 | 调研范围 |
| --- | --- | --- |
| opencode | `code-cli/opencode/` | 本地引擎发现（Ollama、LM Studio、vLLM），默认上下文，推理档位来源 |
| pi | `code-cli/pi/` | llama.cpp 发现，默认上下文，推理判断 |
| codex | `code-cli/codex/` | 默认上下文，本地引擎客户端 |
| kimi-code | `code-cli/kimi-code/` | 模型目录字段，档位被拒绝时的处理 |
| deepseek-harness | `code-cli/deepseek-harness/` | 通用 `/models` 发现，默认上下文 |
| claude-code | `code-cli/claude-code/` | 模型能力来源，默认上下文 |

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | ohbaby 取舍 |
| --- | --- | --- | --- |
| opencode | vLLM 适配读 `/v1/models` 的 `max_model_len`（`packages/core/src/plugin/provider/vllm.ts`） | 和 oMLX 用的是同一个字段名 | **采用**：只加字段名，不做 vLLM 专用适配 |
| opencode | Ollama、LM Studio 各写一个插件，调各自的专用接口 | ohbaby 在标准接口里拿不到 LM Studio 的上下文 | **不采用**：违反"不为引擎专用接口做适配"的原则 |
| pi | llama.cpp 读 `/props`，优先用实际运行的 `n_ctx` | 区分"模型上限"和"实际加载" | **不采用**：属于引擎专用接口；用户手填即可表达实际加载的值 |
| 所有项目 | 都不主动发请求试探推理档位，靠目录或用户配置 | 说明 ohbaby 的主动探测本来就是额外能力 | **维持现状**：对云端端点有效，不为本地引擎改 |
| kimi-code | 档位被拒绝后匹配报错文本，提示用户改配置 | 事后提示，而不是事前探测 | **不采用**：本轮不改档位 |

## 3.3 默认上下文对比

| 项目 | 识别不到时的默认值 | 能否按模型手填 |
| --- | --- | --- |
| opencode | 0（不做上限控制） | 能 |
| pi | 128,000 | 能 |
| codex | 272,000，只用 95% | 只能全局设置 |
| kimi-code | 没有默认值，必须配置 | 能 |
| deepseek-harness | 1,000,000 | 能 |
| claude-code | 200,000 | 不能 |
| ohbaby | 1,000,000 | 能 |

ohbaby 和 deepseek-harness 一样用 1,000,000。讨论中考虑过按本机地址改成 128K，因为会误伤 Magpie 而放弃，见 00 §4。

## 3.4 明确不借鉴

- 按引擎写专用发现插件（opencode、pi）：换引擎就要重新适配。
- 默认值设为 0 或要求必填（opencode、kimi-code）：会改变现有端点的行为。

## 3.5 对 02 方案的影响

- 决策"`max_model_len` 加到字段清单"直接参考了 opencode 的 vLLM 适配。
- 决策"推理档位维持现状"得到了旁证：所有参考项目都不靠请求试探档位。
