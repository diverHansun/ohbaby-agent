# 本地推理引擎的模型识别与兼容

状态：improve-1 规划完成，待用户审查（2026-12-05）

## 议题

ohbaby 对云端端点和 Magpie 已经适配良好。接入 oMLX、LM Studio 这类本地推理引擎时，上下文和推理档位的识别有偏差。本议题在不影响现有端点、不为引擎专用接口做适配的前提下，补上通用兼容。

## 范围

| 本轮做 | 本轮不做 |
| --- | --- |
| 模型目录补读 `max_model_len` | 推理档位识别（维持现状） |
| 识别不到上下文时，Web 设置页 Context window 下方加一行小字提示 | 按本机地址区分行为、读引擎专用接口 |
| | TUI 提示、自定义压缩触发时机、工具定义按需加载 |

完整的取舍见 [improve-1/00-discussion.md](improve-1/00-discussion.md)。

## 轮次地图

| 轮次 | 开启日期 | 触发事件 | 状态 |
| --- | --- | --- | --- |
| [improve-1](improve-1/) | 2026-12-05 | 首轮 | 规划完成，待审查 |

## improve-1 文档地图

| 文档 | 内容 |
| --- | --- |
| [00-discussion.md](improve-1/00-discussion.md) | 已确认的原则、要做和不做的事、用户确认记录 |
| [01-problem-analysis-and-current-state.md](improve-1/01-problem-analysis-and-current-state.md) | 实测数据、代码现状、问题根因 |
| [02-optimization-plan-and-change-scope.md](improve-1/02-optimization-plan-and-change-scope.md) | 改动方案、显示条件、风险与回滚 |
| [03-reference-projects.md](improve-1/03-reference-projects.md) | opencode、pi、codex 等 6 个项目的做法与取舍 |
| [04-test-and-acceptance.md](improve-1/04-test-and-acceptance.md) | 测试用例、回归清单、验收标准 |
| `05-implementation-acceptance.md` | 实施完成后由验收模式写入，规划期不存在 |

## 实施契约

实施在新会话中进行：按 02 改代码，按 04 自测。本规划会话不写代码。
