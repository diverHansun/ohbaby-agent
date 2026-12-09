# 5. 实施验收（improve-1）

> 2026-12-09，分支 `diverHansun/history-recall-frontend`（从 `diverHansun/history-recall-backend@c9b7e4d4` 切出）。按 [02](./02-optimization-plan-and-change-scope.md) 实施，按 [04](./04-test-and-acceptance.md) 验收。截图都在 `/tmp/ohbaby-frontend-qa/`。

---

## 5.1 结论

三个 Stage 都已实施，W1–W4、U1–U3、M1–M4 的自动化测试全部通过，E1、E2 在 Orca 内置浏览器中走查通过。只改了 `apps/ohbaby-web/` 和 `packages/ohbaby-cli/src/tui/`，没有动后端和 SDK。

| Stage | 提交 | 内容 |
| :--- | :--- | :--- |
| 1 | `179969e6` | Web：`history` 在消息流始终隐藏；活动状态槽显示 `Recalling x session memories`；新增 `recalling` 点状动效和 300 ms 防闪保持；dev mock 场景 `recall` / `recall-multi` / `recall-replay` |
| 2 | `245f98cc` | TUI：`history` 加入隐藏集；底部 `WorkingSpinner` 在回查时换成 recall 文案 |
| 3 | 本文所在提交 | Web：Memory 设置页与开关、读写链路、mock、测试和本文 |

---

## 5.2 自动化测试

在仓库根目录执行。

| ID | 文件 | 用例 | 结果 |
| :--- | :--- | :--- | :--- |
| W1 | `apps/ohbaby-web/src/ui/conversation/history-recall.unit.test.tsx` | `pending` 和 `running` 各一例：状态槽只有一行、文字是 `Recalling 1 session memory`、点状动效是 13 个点的 `recalling`、没有 `Thinking`、没有工具卡片、不泄露参数 | 通过 |
| W2 | 同上 | 3 个调用显示 `memories`，一个结果到达后变成 2；只计最后一条 assistant 消息 | 通过 |
| W3 | 同上 | 成功、失败（有 / 无结果）、中断四种结束方式都退出回查且彻底隐藏；只含回查的消息整条不渲染；正文 + 回查的消息保留正文并带上 `hiddenToolCalls: true`，`projectRunProcesses` 不把它当成最终回答；历史会话、其他 run、已有 `outcome` 的 run 中的孤儿调用都不触发 | 通过 |
| W4 | 同上 | 回查结束后保持 299 ms 仍在、300 ms 消失；保持期间 `Thinking` 到达时立刻换成 `Thinking`，始终只有一行；无隐藏项时返回原数组引用；`todo` 隐藏照旧，未改动的消息保持原对象 | 通过 |
| W（动效） | `apps/ohbaby-web/src/ui/conversation/activity-mark.unit.test.ts` | `recalling` 首尾闭合、不出框、每圈只在不可见时出生和退场、向外扩散、静止态是一圈清楚的六点加核心 | 通过 |
| U1 | `packages/ohbaby-cli/src/tui/store/history-recall.unit.test.tsx` | `WorkingSpinner` 显示 `Recalling 1 session memory` / `Recalling 3 session memories`，只有一个 ✻；计数为 0 时恢复原文案；`pending` / `running` 都计入，结果到达后 3 → 2 | 通过 |
| U2 | 同上 | `pending`、`running`、已结束三种状态下，`history` 都不进 `messages`、`committedItems`、`liveMessage`，渲染结果里没有 `history(` 和参数；后面的工具和正文照常显示；只含回查的消息在 run 结束后不进滚动区 | 通过 |
| U3 | 同上 | 历史会话的未结束调用不显示 recall、不出 spinner；中断调用、旧 run 的调用、已结束 run 都计 0；下一步开始后恢复原文案 | 通过 |
| M1 | `apps/ohbaby-web/src/ui/settings/SettingsDialog.integration.test.tsx` | 导航顺序断言改为 Models、Memory、MCP、Skills、Web search、Archived、About | 通过 |
| M2 | 同上（`describe("Memory")`） | `aria-checked` 与缓存一致（默认 `false`）；`aria-labelledby` 指向 `Session recall`，`aria-describedby` 指向说明文字；读取失败显示与其他区块一致的错误和 Retry，Retry 后显示开关 | 通过 |
| M3 | 同上 | 点击发出 `{ enabled: true }`；保存中 `aria-checked="true"`、`aria-disabled="true"`，再点不会重复发送；成功后保持开启；失败时回到关闭、显示 `Could not save the setting`，并加入 `aria-describedby` | 通过 |
| M4 | `apps/ohbaby-web/src/runtime/settings-layer.unit.test.ts` | `search`、`mcp`、`model`、`skills`、`agents` 的变更不重读 `history`；`history` 变更重读一次；`updateHistory` 的返回值写入缓存 | 通过 |

全量与构建：

| 项 | 结果 |
| :--- | :--- |
| Web 全量 `pnpm exec vitest run apps/ohbaby-web` | 122 个文件、1622 个用例全部通过 |
| TUI 全量 `pnpm exec vitest run packages/ohbaby-cli/src/tui` | 83 个文件、920 个用例全部通过 |
| `pnpm run lint` | 0 个错误；335 个警告都是改动前就有的，改动和新增的文件没有警告（`app.tsx` 里 3 个旧警告不在改动行） |
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过 |
| Prettier | `apps/ohbaby-web/src`、`packages/ohbaby-cli/src/tui` 全部符合 |

---

## 5.3 E1：活动状态槽走查

环境：`vite dev`，`?mock=recall`、`?mock=recall-multi`、`?mock=recall-replay`，视口 1280 × 800。

| 检查点 | 结果 | 截图 / 记录 |
| :--- | :--- | :--- |
| 1 个回查（`pending`） | 状态槽显示 `Recalling 1 session memory`，与 `Thinking` 同位置、同字号、同扫光；消息流里没有工具卡片 | `/tmp/ohbaby-frontend-qa/recall-active-1.png` |
| 3 个回查 | 显示 `Recalling 3 session memories` | `/tmp/ohbaby-frontend-qa/recall-active-multi.png` |
| 点状动效 | 把一个周期里的 8 帧放大排开：核心向外吐出一圈六点，慢慢张开、略微旋转、在边缘淡出；第二圈错开半瓣、晚半个周期跟上。与 `thinking` 的三点波浪、`compacting` 的向内螺旋都能一眼分开。第一版新生的一圈在核心附近挤成一团，已改成更淡、更小地从核心浮出，同一时刻只有一圈清楚可见 | `/tmp/ohbaby-frontend-qa/recall-motion-frames.png` |
| 减少动态效果 | `prefers-reduced-motion: reduce` 下点停在静止态（一圈六点加核心，右上角为放大图），文字扫光关闭 | `/tmp/ohbaby-frontend-qa/recall-reduced-motion.png` |
| 切换与防闪 | `recall-replay` 循环两轮，逐帧记录状态槽：`Thinking → Recalling 2 → Recalling 1 → Thinking`，中间没有空帧，`.ohb-thinking` 始终只有 1 行、高度始终 18 px | `/tmp/ohbaby-frontend-qa/recall-replay-transitions.txt` |

`recall-replay-transitions.txt` 中的 `(none)` 出现在回放最后一步正文写完、run 仍在运行的时候，是 mock 没有结束 run 造成的，与回查无关。

---

## 5.4 E2：Memory 页走查

| 检查点 | 结果 | 截图 |
| :--- | :--- | :--- |
| 位置与默认状态 | Memory 在 Models 正下方；一行布局，左边 `Session recall`（13.5 px、500 字重）和两行灰色说明，右边 28 × 16 的开关，关闭时是中性灰轨道、白色圆点；无卡片、无边框、无 On/Off 文字 | `/tmp/ohbaby-frontend-qa/memory-off.png` |
| 开启 | 轨道变为 `--accent`（#18181b），圆点右移；宽度保持 28 px，没有布局跳动 | `/tmp/ohbaby-frontend-qa/memory-on.png` |
| 键盘 | 从最后一个导航项按 Tab 进入开关，`:focus-visible` 显示 `--focus-ring` 胶囊形焦点环；空格切换开 / 关，保存期间焦点一直留在开关上（用 `aria-disabled` 而不是 `disabled`，避免浏览器把焦点移走） | `/tmp/ohbaby-frontend-qa/memory-focus.png`、`/tmp/ohbaby-frontend-qa/memory-focus-space-off.png` |
| 读取失败 | `?mock=settings-errors` 第一次读取失败，显示 `Couldn't load these settings.` 和 Retry，与其他区块一致 | `/tmp/ohbaby-frontend-qa/memory-load-error.png` |
| 保存失败 | 点击后先显示开启（`aria-disabled="true"`），失败后弹回关闭，下方一行红字 `Could not save the setting`；全过程开关宽度都是 28 px | `/tmp/ohbaby-frontend-qa/memory-error.png` |
| 过渡 | 正常时轨道和圆点过渡 150 ms；减少动态效果下没有过渡 | （计算样式检查） |
| 真实 daemon | 在临时 `HOME` / `OHBABY_HOME` 下用本分支构建的 `ohbaby serve` 起 daemon，不碰用户自己的配置。初始读取为关闭；点击开启后 `PUT /v1/settings/history` 写入 `.ohbaby/tools/history.json`（`{"enabled": true}`）；刷新页面后仍为开启，`GET /v1/settings/history` 返回 `{"ok":true,"enabled":true}`；在第二个标签页关闭开关，第一个标签页不刷新也同步变为关闭（`settings.changed` 生效） | `/tmp/ohbaby-frontend-qa/memory-live-off.png`、`/tmp/ohbaby-frontend-qa/memory-live-on-after-reload.png` |

未在本轮前端走查中完成的一项：04 E2 的「打开开关后发一条新消息，确认开关已生效」。这需要配置真实模型，并且会话已被压缩两次，属于后端行为；后端议题的真实模型验收已覆盖，见 [后端 05 §5.3](../../2026-12-08-in-session-history-recall/improve-1/05-implementation-acceptance.md)。

走查时发现一个与本议题无关的工具问题：对内置浏览器设置过 `--scale` 大于 1 的视口后，`orca click` 的坐标会被放大一倍，点不到元素；重新设置 `--scale 1` 后恢复正常。页面本身没有问题。

---

## 5.5 与 02 的对齐和偏差

| 项 | 说明 |
| :--- | :--- |
| `filterTodoToolMessages` 补 `hiddenToolCalls` | 按 02 做了。实现上对所有被隐藏的工具调用都补标记（包括 `todo`），语义与 SDK 注释「This step called tools the transcript does not show」一致。没有隐藏项的消息保持原对象 |
| `hasVisibleProgress` | 额外让它不把 `history` 调用当作可见进展。否则一个只含 `history` 的步骤在请求未结束时，`Thinking` 会消失，而 `history` 又被隐藏，页面会短暂空白 |
| 中断调用 | 除 02 的「`pending` / `running` 且无结果」外，还排除了带 `endReason` 的调用，避免中断后状态还停在 `running` 的调用一直计数 |
| TUI 计数 | 用选择器 `selectActiveRecallCount` 从未过滤的会话消息里算，不新增 store 字段。TUI 没有做 300 ms 保持（02 没有要求） |
| 关闭态颜色 | `tokens.css` 新增 `--switch-off`、`--switch-off-hover`、`--shadow-switch-thumb` 三个变量，因为 tokens 是唯一允许写颜色字面量的文件 |
| dev mock | 新增 `src/dev/mock-recall.ts` 和三个场景，只在 `vite dev` 里使用 |
| 未改动 | `tool-card.tsx`、`messages.css` 的 `.ohb-tool-panel` 扫光选择器、`packages/ohbaby-agent/`、`packages/ohbaby-server/`、`packages/ohbaby-sdk/` |
