# 5. 实施与验收

2026-12-05，基线为 `main` 的 `e01313ec`。实现由 Pi 的 `magpie/auto/claude-opus-5-5`（`high`）完成，主代理独立核对改动、运行测试并完成浏览器验收。

## 实施

- 在上下文字段清单末尾追加 `max_model_len`。原有字段和手填值保留各自的优先级。
- Web 设置页沿用 `ohb-field-note`，在 Context window 输入框下显示 “No context reported. Enter your server’s context window.”。初稿在桌面弹窗里换成两行，验收时缩短了文案。More options 仍默认折叠。

## 真机和浏览器结果

从本次构建启动独立 ohbaby 服务，使用临时数据库和模型配置副本。用内置浏览器操作真实设置页，并从服务响应和临时配置文件核对持久化结果。

| 场景 | 结果 |
| --- | --- |
| oMLX 直连 `Qwen3.8-27B-Uncensored-MLX` | 点击 Detect again 后显示 `262,144 (detected)`，配置里保存为 `262144`，小字隐藏。 |
| LM Studio 同一模型，加载上下文为 4,096 | 标准 `/v1/models` 找得到模型，但未报告上下文。新增时提示隐藏，保存并重新打开后显示一行淡色小字，占位符仍是 `1,000,000 (default)`。手填 `4096` 后提示立即隐藏。 |
| Magpie 转发 oMLX 的已保存条目 | 手填值 `320000` 保留，提示隐藏。 |
| Magpie 的 `auto/claude-opus-5-5` | 对照基线和新构建，均检测到 1,000,000，上下文和 Reasoning Effort 档位一致。网页点 Detect again 后仍显示 `1,000,000 (detected)`。 |
| ZenMux 的 `deepseek-v4.1-flash` | 两个版本的目录探测均返回 `model-not-found`，实际沿用默认 1,000,000。Reasoning Effort 档位一致。新构建按规则显示手填提示。 |

LM Studio 的 4K 实例收到一笔超长输入后返回 HTTP 400，错误指出初始提示保留的 token 已超过上下文长度。该请求的输出上限为 8。测试期间依次使用 LM Studio 和 oMLX，未并行加载两个 27B 实例。macOS 未报告热告警。

## 自动化检查

- T1–T4 和 W1–W8 通过。加入回归用例后、改生产代码前，48 项定向测试中有 9 项按预期失败。最终文案的定向复测为 48 项通过。
- 模型配置和 Web 设置目录定向回归共 31 个测试文件、399 项通过。
- 全仓构建和类型检查通过，最终 Web 资源已重新构建并进行上述目视验收。全仓 lint 为 0 错误、333 条警告，四个改动文件无警告。
- 全仓测试为 806 个文件通过、10 个文件跳过。共 10,121 项通过、28 项跳过。
