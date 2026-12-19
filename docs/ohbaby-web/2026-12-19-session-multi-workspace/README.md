# 会话多工作区的 Web 交互

2026-12-19 已实施，见[验收结果与截图](../../problem-lists/2026-12-18-session-multi-workspace/improve-1/05-implementation-acceptance.md)。用户在输入框处为会话选择多个本地目录，新会话和已有会话使用同一个入口。本轮只做 Web，TUI 另行讨论。

目录的授权、保存和生效规则以[后端讨论结论](../../problem-lists/2026-12-18-session-multi-workspace/improve-1/00-discussion.md)为准，用户操作见[前端交互用例](../../problem-lists/2026-12-18-session-multi-workspace/improve-1/frontend-use-cases.md)。

## 1. 入口（已确认）

输入框底部常驻一个工作区按钮，放在权限按钮右侧。发送首条消息前后，按钮位置不变。它替代问候语下方的 `WorkspacePicker`。

- 按钮沿用无边框文字样式，由文件夹图标、主目录名和附加目录数量组成，例如 `ohbaby-agent +1`。
- 从命令行启动 `ohbaby serve` 时，Web 按实际启动目录打开。示例中的目录名不作为默认值。
- 普通新会话默认不绑定目录，按钮显示 `Choose workspaces`。从侧栏某个目录新建会话时，该目录就是主目录。后续 App 直接启动时，默认也显示 `Choose workspaces`。
- 鼠标悬停时，按主目录、附加目录的顺序列出所有目录在运行 `ohbaby serve` 的机器上的绝对路径。

点击文件夹图标或目录名，直接打开 `Workspaces for this chat` 面板。无论当前选了几个目录，都能在同一个面板中查看选择、搜索工作区或点 `Open folder…` 浏览其他位置。

## 2. 编辑对话框（已确认）

布局参考用户提供的 Codex `Create project` 截图，只借鉴目录列表。工作区属于当前会话，因此不设项目名称，标题为 `Workspaces for this chat`。

```text
┌ Workspaces for this chat ───────────────── × ┐
│ 🔍 Search workspaces…         Open folder…    │
│ 📁 ohbaby-agent                      Primary │
│ 📁 pi                      Make primary    × │  ← 鼠标停在这一行
│ 📁 kimi-code                               × │
│                                Cancel   Save │
└──────────────────────────────────────────────┘
```

- 每行显示文件夹图标和目录名。顶部固定显示搜索框和 `Open folder…`，下方默认只列出已选目录。
- **同名目录直接显示能区分它们的最短父路径。** 例如两个 `src` 显示为 `frontend/src` 和 `backend/src`。若父目录也同名，继续向上补一级，直到能区分。鼠标悬停在目录行时显示该目录的本机绝对路径。编辑列表和 Files 根目录菜单共用这条规则，触屏上也能直接区分。显示名不参与目录匹配。
- 主目录始终显示 `Primary`。它和 `Make primary` 都是普通文字，不加边框或底色。
- `Make primary` 只在鼠标停到该行，或键盘焦点进入该行时出现。出现时不改变行高，也不推动其他内容。触屏没有悬停状态，始终显示。
- 还有附加目录时，主目录不显示移除按钮。用户先将另一个目录设为主，原主目录变为附加目录后即可移除。只剩一个目录时显示移除按钮，移除后按钮恢复为 `Choose workspaces`。
- 新会话点 `Save` 更新草稿，发送首条消息时随会话保存。主目录有变化时，先完成登记和连接，成功后再关闭对话框。已有会话点 `Save` 一次提交主目录和全部附加目录。
- 点 `Cancel`、右上角关闭按钮或按 Esc，只放弃本窗口未保存的修改，保留其他窗口已经保存的选择。

### 添加目录（已确认）

输入目录名或路径，面板内直接显示匹配的已选目录和最近用过的工作区。搜索忽略大小写。点击带 `+` 的结果就会添加该目录，清空搜索并显示完整选择。搜索框里有内容时，按 Esc 先清空搜索。搜索不会改变已选目录。

点 `Open folder…` 直接打开文件夹选择窗口。即使搜索没有匹配项，仍然可以浏览其他目录。

| 运行形态 | 打开的窗口 |
| --- | --- |
| 浏览器 | 现有的网页内浏览窗口 `DirectoryPickerDialog` |
| App | 操作系统的文件夹选择窗口，调用 App 议题已确定的 [`pickDirectory()`](../../problem-lists/2026-11-21-app-packaging/improve-1/00-discussion.md)。随 App 实施，不在本轮范围 |

- 每次选一个目录。选中后追加到列表末尾，作为附加目录。原来没有目录时，它就是主目录。
- 网页内浏览窗口从当前主目录的上一级开始，方便选择相邻的仓库。没有主目录，或上一级目录无法读取时，从最顶层的 `Locations` 开始。用户仍可返回上级或点 `Locations` 去其他位置。
- 取消选择时列表不变。选中的目录已在列表中时不重复添加。
- 侧栏保留 `Open folder…`，用于登记工作区，不改变当前会话或草稿的目录选择。

浏览器中不由 `ohbaby serve` 弹出系统窗口。项目曾经这样实现，2026-07-14 因 Windows 上的问题移除：隐藏 PowerShell 控制台时窗口可能不可见，显示窗口又会露出控制台。详见[当时的分析](../../problem-lists/2026-07-14-web-directory-picker/01-problem-analysis.md)。

## 3. 悬停样式（已确认）

对话框内的目录行、`Make primary`、移除按钮和 `Open folder…` 在悬停时都不加阴影或底色，只加深图标和文字。

| 元素 | 默认 | 悬停 |
| --- | --- | --- |
| 移除按钮、关闭按钮 | `--text-dim` | `--text` |
| `Open folder…` 的图标和文字 | `--text-muted` | `--text` |
| `Make primary` | `--text-muted` | 鼠标停在文字上时为 `--text` |
| 目录行的文件夹图标 | `--text-dim` | `--text` |

移除和关闭按钮复用 `IconButton`，它现有的悬停样式已符合这条规则。键盘焦点仍显示焦点框，鼠标点击时不显示。

## 4. 其余状态沿用现有设计

用户要求保持简洁，不重新设计。以下细节按[现有交互规则](../redesign-2026-10/04-interaction-and-states.md)确定，不增加新的提示样式。工作区按钮的位置、在已有会话中的显示和手机控制行以本文为准，取代 [2026-10 改版](../redesign-2026-10/README.md) D22、D29 及其 03、04、05 文档中的对应规则。

| 情况 | 行为 |
| --- | --- |
| 没有改动 | `Save` 不可点 |
| 首条消息正在创建会话 | 从提交到新会话绑定完成，暂时禁用该草稿的工作区按钮。创建失败后恢复原选择并允许修改。普通消息、带图片的消息和创建会话的 Skill 命令都遵守这条规则 |
| 保存中 | `Save` 转圈，返回前不能重复提交或关闭对话框 |
| 保存成功 | 关闭对话框，不显示成功提示 |
| 保存失败，包括新会话连接新主目录失败 | 对话框保持打开，保留改动，在按钮上方用一行文字写明原因。若等待期间其他窗口已更改该会话的选择，优先按下方的跨窗口规则刷新，不恢复旧列表 |
| 已有会话的目录失效 | 目录名后显示灰字 `Unavailable`，与会话菜单相同。可以移除，不能设为主 |
| 新会话的附加目录失效 | 发送时由后端校验，按现有的创建失败处理，文字放回输入框并显示原因 |
| 主目录失效，会话无法打开 | 沿用现有错误提示，用户从会话菜单的 `Move to workspace…` 换目录 |
| 运行中换主目录、移除附加目录或清空目录 | 直接保存，不弹确认，也不额外提示 |
| 父子目录同时选择 | 正常显示为两行，不额外提示 |
| 对话框打开期间，其他窗口已保存新的目录选择 | 收到通知后立即更新列表，丢弃本地未保存的修改，在错误位置显示 `Workspaces changed elsewhere. Review and save again.`。重新编辑前不能保存旧列表 |

- **侧栏 `Move to workspace…`** 保留，行为不变，用于快速更换主目录。它与附加目录的关系见后端讨论结论第 05 节。
- **侧栏新建会话** 沿用现有行为，以所点的工作区作为唯一目录开始新草稿，不带入上一份草稿的附加目录。在侧栏隐藏草稿的主目录时，整组选择一并清空。
- **Files 面板** 在现有的根目录下拉中，将附加目录列在主目录之后，再列 `Session files`。主目录仍标注 `Workspace`。切换只影响浏览，不改变会话的主目录。增删目录后，仍在列表中的目录保留预览和展开状态，被移除的目录则清除。若正在浏览该目录，切回主目录，没有主目录时切到 `Session files`。
- **手机**。视口宽度小于 520 px 时，工作区按钮只显示文件夹图标，朗读文字保留选择提示或目录信息。对话框宽度随屏幕收窄。目录过多时只滚动目录列表，标题和按钮始终可见。
- **桌面窄栏**。桌面视口至少 640 px，输入框容器不超过 445 px 时，权限和工作区排在第一行，模型和发送按钮排在第二行。收起侧栏后，空间足够就恢复单行。

## 5. 前端接入位置

| 位置 | 改动 |
| --- | --- |
| [`WorkspacePicker.tsx`](../../../apps/ohbaby-web/src/ui/composer/WorkspacePicker.tsx) | 显示主目录和附加目录数量，点击直接打开工作区面板 |
| [`ComposerControls.tsx`](../../../apps/ohbaby-web/src/ui/composer/ComposerControls.tsx)、[`DraftHero.tsx`](../../../apps/ohbaby-web/src/ui/session/DraftHero.tsx)、[`DraftFallback.tsx`](../../../apps/ohbaby-web/src/ui/session/DraftFallback.tsx) | 将工作区按钮从问候语下方移到输入框底部。连接失败时的草稿页也保留这个按钮 |
| 新增编辑对话框 | 复用 [`ConfirmDialog.tsx`](../../../apps/ohbaby-web/src/ui/shared/ConfirmDialog.tsx) 的样式、焦点管理和错误位置 |
| [`DirectoryPickerDialog.tsx`](../../../apps/ohbaby-web/src/ui/workspace/directory-picker/DirectoryPickerDialog.tsx) | 增加起始目录参数，界面不变。与编辑对话框并列渲染，显示在最上层。打开期间焦点留在窗口内，按 Esc 只关闭它，关闭后焦点回到 `Open folder…` |
| [`AppController.tsx`](../../../apps/ohbaby-web/src/ui/shell/AppController.tsx) | `Open folder…` 只把路径交回对话框，不调用会登记工作区的 `openFolder`。新会话保存失败时，原因交给对话框显示，不走右上角通知 |
| [`draft.ts`](../../../apps/ohbaby-web/src/store/draft.ts) | 草稿同时保存主目录和附加目录，刷新页面后仍在。旧草稿按没有附加目录读取。两者作为一个整体更新、清空和恢复，规则见下文 |
| [`usePromptSubmission.ts`](../../../apps/ohbaby-web/src/ui/session/usePromptSubmission.ts)、[`runtime/index.ts`](../../../apps/ohbaby-web/src/runtime/index.ts) | 普通消息（含图片）和 Skill 命令走不同的发送路径。创建会话时都提交发送那一刻的完整选择，并按第 4 节暂时禁止修改该草稿的工作区 |
| [`RootPicker.tsx`](../../../apps/ohbaby-web/src/ui/side-panel/files/RootPicker.tsx)、[`files-tab.ts`](../../../apps/ohbaby-web/src/ui/side-panel/files/files-tab.ts) | 根目录选项和面板状态按实际目录区分 |
| [`file-paths.ts`](../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts)、[`files-store.ts`](../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts)、[`use-files-panel.ts`](../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts) | 缓存键加入实际目录，区分不同目录中的同名文件。目录选择变化后重新读取内容，只清除被移除目录的面板状态。现有代码会清空全部工作区状态 |

**草稿的目录选择是一个整体。**

- 从侧栏新建会话，或主目录因隐藏、失效而清空时，附加目录一并清空。即使新旧主目录相同，也要清空。
- 连接新主目录失败时，恢复原来的整组选择。
- 只改附加目录时更新草稿，不重新连接。附加目录不登记到侧栏，也不建立连接。

### 同一会话在多个窗口中打开

多个页面连接同一个 `ohbaby serve`，共享后端保存的那一份会话工作区。侧栏可能隐藏工作区，按钮和对话框直接读取当前会话的选择。各窗口未发送的新会话草稿互相独立。

- **保存后立即同步。** 后端提交成功就通过现有的 `files.scope-changed` 事件推送完整选择，发起保存的页面也会收到。各页面按会话 ID 更新按钮、编辑列表和 Files 根目录选项。即使 Files 面板关闭，也要接收通知，无需等用户切回窗口。
- **自己的保存只处理一次。** 保存中的页面按 `sessionId` 和 `fileGeneration` 核对通知与保存结果。两者一致时正常关闭对话框，不显示其他窗口修改的提示。通知先到时等保存结果再判断。
- **切回页面时核对最新选择。** 切回窗口或标签页、连接恢复时，读取 `active-owner` 补上可能错过的变更。选择没变就保留未保存的修改。若保存回包和通知的代次不同，也以重新读取的结果为准，避免晚到的回包覆盖新选择。

## 6. 需要后端配合

后端现状和具体要求见[后端设计议题第 6 节](../../problem-lists/2026-12-18-session-multi-workspace/improve-1/backend-topics.md)。

- **首条消息携带目录选择**。普通消息和 Skill 命令的请求都要支持主目录和完整的附加目录列表。
- **目录可用状态**。会话返回的每个目录都要说明是否可用。附加目录不进入全局工作区列表，前端无法从现有列表判断。
- **保存失败的原因**。目录不可用时，错误信息要指出具体目录，前端直接显示。
- **目录变更通知**。会话的目录选择变化后，已打开该会话的页面要收到最新的完整选择。
