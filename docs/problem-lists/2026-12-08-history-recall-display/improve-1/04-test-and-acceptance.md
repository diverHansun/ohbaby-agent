# 4. 测试与验收标准

> 对应 [02](./02-optimization-plan-and-change-scope.md) 的三个 Stage。在仓库根目录用 `pnpm exec vitest run <文件路径>` 执行。

---

## 4.1 关键场景

| ID | 场景 | 类型 | 验证点 | Stage |
| :--- | :--- | :--- | :--- | :--- |
| W1 | 活动状态槽显示 | Web 单测 | 活动 run 中有 1 个运行中（`pending` 或 `running` 且无结果）的 `history` 调用时，`.ohb-thinking` 状态槽显示 `Recalling 1 session memory` 与 `motion="recalling"` 点状动效，不显示 `Thinking`，消息流中无工具卡片且不泄露参数和结果 | 1 |
| W2 | 并行计数 | Web 单测 | 当前活动 run 最后一条 assistant 消息里有 3 个未结束的 `history` 调用时显示 `Recalling 3 session memories`；其中 1 个结束后变为 `Recalling 2 session memories` | 1 |
| W3 | 隐藏与孤儿防护 | Web 单测 | 调用结束（成功、失败、中断各一例）后退出回查状态且消息流中彻底隐藏；只含回查的消息整条不渲染；含正文/推理 + 回查的消息保留正文/推理并带上 `hiddenToolCalls: true`（不当成最终回答）；**历史会话或非活动 run 中没有 `tool-result` 的孤儿 `history` 调用绝不触发显示** | 1 |
| W4 | 防闪烁与回归 | Web 单测 | 回查结束到下一轮 `Thinking` 之间有约 300 ms 防空窗保持且不叠加两行；`todo` 隐藏与非隐藏消息数组引用快路径不受影响 | 1 |
| U1 | TUI 状态切换 | TUI 单测 | 活动 run 有运行中（含 `pending` / `running`）的 `history` 调用时，底部 `WorkingSpinner` 切换为 `Recalling 1 session memory` / `Recalling 3 session memories`，不出现第二个 ✻ | 2 |
| U2 | TUI 始终隐藏 | TUI 单测 | `history` 在 `pending`、运行中及结束后均不进入 transcript 和 `<Static>` 滚动区，绝不泄露 `history({...})` 参数；后面的工具和正文照常显示 | 2 |
| U3 | 孤儿与非活动回归 | TUI 单测 | 历史会话或中断残留的无结果 `history` 调用在加载/空闲时不会冻结 spinner，也不会落回普通工具行 | 2 |
| M1 | 导航顺序 | Web 集成（更新 `SettingsDialog.integration.test.tsx:178` 的精确断言） | 导航为 Models、Memory、MCP、Skills、Web search、Archived、About | 3 |
| M2 | 读取与显示 | Web 集成 | 打开 Memory 页时读取开关，`aria-checked` 与服务端一致；读取失败时显示与其他区块一致的错误和 Retry | 3 |
| M3 | 点一下就保存 | Web 集成 | 点开关后发出 `{ enabled: true }`，保存期间按钮禁用，成功后保持开启；失败时弹回关闭并显示一行错误 | 3 |
| M4 | 跨窗口刷新 | Web 单测（扩展 `runtime/settings-layer.unit.test.ts`） | 收到 `settings.changed` 且 `domains` 含 `history` 时，重新读取 `history` 资源；其他域不触发 | 3 |
| E1 | 真实浏览器走查 | 手工 | 在内置浏览器中跑一个触发 `history` 的会话，截图确认活动状态槽中 `recalling` 点状动效、`Recalling x session memories` 扫光质感与 `Thinking`/`Compacting` 视觉一致、结束后平滑切回无跳动；开启「减少动态效果」后确认动画和扫光均静止 | 1 |
| E2 | Memory 页走查 | 手工 | 在内置浏览器中打开设置，截图确认 Memory 页的位置、开关的样式和键盘操作（Tab 聚焦、空格切换）；打开开关后发一条新消息，确认开关已生效（后端落地后） | 3 |

---

## 4.2 回归清单

- Web 与 TUI 的工具卡片、todo 隐藏、`select_tools` 隐藏的现有测试全部通过。
- 不触发 `history` 的会话，显示与改动前完全一致。

---

## 4.3 验收标准

| 项 | 标准 | 如何验证 |
| :--- | :--- | :--- |
| 功能 | W1–W4、U1–U3、M1–M4 通过 | 对应测试文件，核对用例数不为 0 |
| 视觉 | E1 截图符合 00 的 F1–F3、F6；E2 截图符合 F10–F11 | 手工截图，写入 `05-implementation-acceptance.md` |
| 回归 | 4.2 全部通过 | 全量测试 |
