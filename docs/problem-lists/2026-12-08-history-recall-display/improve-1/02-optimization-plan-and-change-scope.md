# 2. 优化方案与改动面

> 交给后续开发会话的执行契约。路径相对仓库根目录。决定编号（F1–F11）见 [00](./00-discussion.md)。

---

## 2.1 方案总览

两端架构完全同构：把 `history` 当成「运行中的活动状态」，而不是消息流里的工具项。

1. **消息流始终隐藏**：Web 与 TUI 里，`history` 调用（无论 `pending`、`running` 还是已结束）连同结果一起从消息流隐藏，并给移除过 `history` 的消息补上 `hiddenToolCalls: true`。parts 可见性在全生命周期内保持稳定，彻底避免历史孤儿调用永久扫光、TUI `<Static>` 下标错位或泄露参数。
2. **活动状态槽展示**：仅当当前活动 run 的最后一条 assistant 消息存在 `status ∈ {pending, running}` 且尚无 `tool-result` 的 `history` 调用（共 `x` 个）时，在活动状态槽展示 `Recalling x session memories`（此时不显示 `Thinking`）。
3. **平滑零跳动**：Web 共用 `.ohb-thinking` 活动状态槽与 `.ohb-activity-label` 扫光（`--text-dim → --text`），配合 `ActivityMark` 的专属 `recalling` 点状动效与约 300 ms 标签保持避免回查结束到下一轮 `Thinking` 之间的空窗闪烁；TUI 直接将底部 `WorkingSpinner` 文案切换为 `Recalling x session memories`，不新增第二个 ✻。

文案生成用一个纯函数，两端各写一份（Web 和 TUI 不共享 UI 代码）：

```ts
function recallLabel(count: number): string {
  return `Recalling ${count} ${count === 1 ? "session memory" : "session memories"}`;
}
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 |
| :--- | :--- | :--- | :--- |
| 识别方式 | 按工具名 `history` | 参考项目都这么做，后端不用改（F8） | 后端加显示标记 |
| 展示形态 | 放进现有活动状态槽，`history` 在消息流始终隐藏 | 零高度跳动、扫光质感统一（3.67:1）、彻底消除孤儿调用永久扫光与 TUI `<Static>` 漏参数（F3、F6、F7） | 消息内联行 |
| 点状动效 | Web 在 `activity-mark.ts` 新增 `recalling` 专属动效（与 `thinking` 三点波浪、`compacting` 向内螺旋聚拢形成清晰区分与呼应） | 与现有品牌动效体系一致，高级克制 | 复用 `thinking` 动效或单独造 CSS 扫光类 |
| 抽象层次 | 只为 `history` 写一个特例 | 目前只有一个工具需要这样显示 | 通用的工具显示注册表 |

---

## 2.3 实施步骤

### Stage 1：Web

- `apps/ohbaby-web/src/ui/conversation/MessageRow.tsx`：
  - 将 `filterTodoToolParts`（`:251`）和 `filterTodoToolMessages`（`:275`）扩展为同时始终隐藏 `history` 工具的 `tool-call` 与 `tool-result`（保留无隐藏项时原样返回原数组的引用快路径）；
  - 当 `filterTodoToolMessages` 移除了 `history` 调用时，给该消息补上 `hiddenToolCalls: true`，确保 `run-process.ts:85` 不会把「正文/推理 + 回查」误当成最终回答；
  - 不需要在 `MessageRow.tsx` 渲染内联 recall 行，也不改动 `messages.css` 的 `.ohb-tool-panel button span.ohb-tool-executing` 选择器。
- `apps/ohbaby-web/src/ui/conversation/activity-mark.ts`：
  - `ActivityMotion` 新增 `"recalling"`，设计区别于 `"thinking"`（三点三角/波浪）和 `"compacting"`（六点向内螺旋聚拢）的专属点状动效（例如由核心向外柔和浮现/涟漪扩散，与压缩形成视觉对称，同时设置清晰的 `restAt` 静止态以支持 `prefers-reduced-motion`）。
- `apps/ohbaby-web/src/ui/conversation/ExecutionProgress.tsx` & `ConversationStream.tsx`：
  - 在 `ConversationStream.tsx` 过滤消息前（或通过未过滤原始消息）计算当前活动 run（`activeRun`）最后一条 assistant 消息中 `status ∈ {pending, running}` 且无对应 `tool-result` 的 `history` 调用数 `recallingCount`；
  - 在 `.ohb-thinking` 活动状态槽（`ModelWaiting`）中把 recalling 作为优先级高于 `Thinking` 的状态：当 `recallingCount > 0` 时渲染 `<ActivityMark motion="recalling" />` + `<span className="ohb-activity-label">{recallLabel(recallingCount)}</span>`（此时不显示 `Thinking` 和计时器，不叠加两行）；
  - 为活动状态槽增加约 300 ms 的防空窗标签保持（`recalling → 空 → Thinking` 之间短暂停留上一个状态直到新状态就绪或超时，且不叠加两行），消除本地 5–20 ms 回查结束瞬间的闪烁与跳动；
  - 仅在 `props.isRunning` 且属于当前活动 run 时生效，历史会话或崩溃遗留的孤儿 `history` 调用绝不会触发显示。

**DoD**：04 中 W1–W4 通过。

### Stage 2：TUI

- `packages/ohbaby-cli/src/tui/store/events.ts`：
  - 将 `history` 加入 `HIDDEN_TRANSCRIPT_TOOLS`（`:1630`），让 `filterHiddenTodoMessages` 始终隐藏 `history` 调用与结果，永远不进入 `<Static>` 滚动区，也不会在 `pending` 阶段闪出普通工具行或泄露参数；
  - 同步跟踪当前活动 run 中尚未结束（`pending` / `running` 且无 `tool-result`）的 `history` 调用计数，提供给底部 `WorkingSpinner`。
- 底部 `WorkingSpinner` 组件：
  - 当当前活动 run 存在运行中的 `history` 调用（`count > 0`）时，将 spinner 文案切换为 `recallLabel(count)`，复用同一个 ✻，不新增第二个 spinner；结束后自动恢复原工作文案。

**DoD**：04 中 U1–U3 通过。

### Stage 3：Web 的 Memory 设置页（F10–F11）

前置条件：后端议题 Stage 3 的 `GET/PUT /v1/settings/history` 和 SDK 类型 `UiSettingsHistory` 已落地。开发时可以先用 mock。

- 数据链路（照 search 的写法）：
  - `apps/ohbaby-web/src/api/daemon/settings-client.ts`：`SettingsApi` 和 `SettingsClient` 加 `getHistory()`、`updateHistory({ enabled })`；
  - `apps/ohbaby-web/src/store/settings-cache.ts`：`SettingsData` 加全局资源 `history: UiSettingsHistory`，不进 `INSTANCE_KINDS`；
  - `apps/ohbaby-web/src/runtime/settings-layer.ts`：`DOMAIN_KINDS` 里后端已加的 `history: []` 改成 `["history"]`，`READERS` 加读取，`writes` 以及 `enqueueWrite`、`write` 的 kind 联合加 `history`，新增 `updateHistory(patch)`；
  - `apps/ohbaby-web/src/dev/mock-settings.ts`：加假数据和读写；`settings-errors` 场景也让 `history` 的读取和保存失败，供 M2、M3 的失败分支使用。
- 导航：`ui/settings/sections.ts` 的 `SettingsSection` 和 `SETTINGS_SECTIONS` 在 `models` 后面插入 `{ id: "memory", label: "Memory" }`，注释里的 “six sections” 改为 seven；`SettingsDialog.tsx` 的 `Section` 加一个分支。
- 新增 `ui/settings/MemorySection.tsx`：
  - `SectionHeader title="Memory"`，`SectionStatus` 显示加载和读取失败，与其他区块一致；
  - 一行无背景无边框布局：左边是 13.5 px `--text` 标签 `Session recall`（字重 500、不用全大写），下面一行 13 px `--text-muted` 说明 `After a session has been compacted twice, the agent can look back at its earlier work. Takes effect the next time the agent starts working.`；右边是开关；
  - 开关用 `<button type="button" role="switch" aria-checked>`，用 `aria-labelledby` 关联标签，`aria-describedby` 关联说明；
  - 点一下就调用 `settings.updateHistory({ enabled: !enabled })`。保存期间按钮禁用（不换成 spinner 避免宽度跳变），界面先显示新状态；失败时回到保存前的状态，在这一行下面显示一行错误（复用 `FieldRow` 的错误样式和 `errorText`）。
- `ui/settings/settings.css`：开关样式（贴合亮色主题与 `acf9f44c` 极简高级风格）。轨道约 28×16 px 圆角，开启用 `--accent`（`#18181b`），关闭用中性灰，圆点白色；过渡 150 ms，`prefers-reduced-motion` 下去掉过渡；`:focus-visible` 用 `--focus-ring`。不加 On/Off 文字标签，不做成卡片。

**DoD**：04 中 M1–M4 通过。

---

## 2.4 改动面

| 位置 | 修改 |
| :--- | :--- |
| `apps/ohbaby-web/src/ui/conversation/MessageRow.tsx` | 始终隐藏 `history` 工具并补 `hiddenToolCalls: true` |
| `apps/ohbaby-web/src/ui/conversation/activity-mark.ts` | 新增 `recalling` 专属点状动效与静止态 |
| `apps/ohbaby-web/src/ui/conversation/ExecutionProgress.tsx`、`ConversationStream.tsx` | 活动状态槽支持 `Recalling x session memories`（替换 `Thinking`）与 ~300 ms 防闪保持 |
| `packages/ohbaby-cli/src/tui/store/events.ts` 及底部 `WorkingSpinner` | `history` 加入隐藏集并跟踪活动回查计数，切换底部 spinner 文案 |
| `apps/ohbaby-web/src/api/daemon/settings-client.ts`、`store/settings-cache.ts`、`runtime/settings-layer.ts`、`dev/mock-settings.ts` | 开关的读写链路 |
| `apps/ohbaby-web/src/ui/settings/sections.ts`、`SettingsDialog.tsx` | 导航加 Memory |
| `apps/ohbaby-web/src/ui/settings/MemorySection.tsx`（新增）、`settings.css` | Memory 页和开关样式 |

不改动：`tool-card.tsx`、`messages.css` 的工具卡片扫光选择器。后端接口和 SDK 类型在后端议题 Stage 3 里做。

---

## 2.5 风险与回滚

- **风险**：用户看不到回查细节，结束后连发生过回查都看不出来，排查问题时不方便。这是用户的取舍（F1、F6）。需要时可以去导出的会话记录里查。
- **回滚**：删掉 `history` 的特例分支，它会自动回到普通工具卡片的显示。Memory 页可以单独去掉，开关文件仍可手动修改。

---

## 2.6 不在本轮

- 点开查看回查细节。
- 全局记忆回顾的显示（只预留文案）。
- 通用的工具显示注册表。
- TUI 的开关界面。
- 通用的开关组件库：只为 Memory 这一处写一个开关。
