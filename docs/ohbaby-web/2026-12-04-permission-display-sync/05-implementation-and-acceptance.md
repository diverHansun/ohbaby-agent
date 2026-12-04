# 会话权限与执行模式验收记录

2026-12-04。验收使用工作树编译出的 Web、CLI 和 daemon，配独立的临时数据库和工作区。模型用本地脚本固定返回工具调用，审批、文件写入、界面和会话保存均走产品代码。

## 第一阶段

在内置浏览器创建同一工作区的 Chat A 和 Chat B。A 在权限卡片选 Full access 并确认。B 保留 Ask for approval。两边都用 Auto 发起相同形式的 Bash 命令，分别写入自己的标记文件。

| 操作 | 浏览器结果 | 磁盘结果 |
| --- | --- | --- |
| A 写入 | 命令直接完成，退出码 0 | 出现 MARK_A |
| B 第一次写入，点 Reject | 出现审批卡，拒绝后工具返回 PermissionRejectedError | MARK_B_REJECT 不存在 |
| B 第二次写入，点 Allow once | 命令完成，卡片仍显示 Ask for approval | 出现 MARK_B_ALLOW |

同时用两个标签打开 A，在其中一个选 Ask for approval，另一个随即显示 Ask for approval。重新将 A 设为 Plan / Full access 后，直接查临时数据库，A、B 的工作目录相同，各自保留两项设置。停止 daemon，用同一数据库重新启动，再刷新两个标签。A 仍是 Plan / Full access，B 仍是 Auto / Ask for approval。此时开始第二阶段。

## 第二阶段

在 A 的输入框按 Shift+Tab，Status 从 Plan / Full access 变为 Auto / Full access。再从卡片选 Ask for approval，Status 显示 Auto / Ask for approval。再按 Shift+Tab 后显示 Plan / Ask for approval。整个过程 B 一直保持 Auto / Ask for approval。目视检查 Status，Mode 和 Permission 各占一行。对一个新草稿做相同的模式切换，Status 显示 Draft、Plan 和 Ask for approval。

将内置浏览器视口设为 390 × 844，在 B 从 More 打开权限卡片，卡片同时提供 Ask for approval 和 Full access。选 Full access 后，在确认框按 Shift+Tab 并取消，B 仍是 Auto / Ask for approval。测试结束后恢复原视口。

真实 TUI 交互测试覆盖输入框快捷键、草稿权限确认和 Status。调度器的定向测试在工具排队和等待审批时切模式，同一调用只审批一次。子会话测试让父会话开启 Full access，后台子任务仍需申请自己的审批。

## 审查中修复的问题

- 同一草稿同时发两条消息时，先到的请求失败，后到的请求仍用这份草稿已确认的设置创建会话。
- 同一个客户端重复发送带启动参数的初始化请求时，共用正在进行的写入，用户随后选的 Ask for approval 可以保留。
- 旧 daemon 不能处理按会话保存的草稿选择。新客户端在握手时检查支持情况，向旧服务发送带显式设置的普通消息或技能首发时提示升级。
- 内存会话从存储删除后，历史界面缓存中的 Full access 不能再用于权限判断。运行时创建的子会话单独验证。

## 最终复核

在第二个全新临时数据库上，A 直接用 Plan / Full access 草稿发送第一条消息。脚本化模型请求执行命令，工具成功写入 MARK_A。B 用新草稿发起相同操作，拒绝后磁盘上没有 MARK_B_REJECT，批准后生成 MARK_B_ALLOW。Status 和数据库都显示 B 为 Auto / Ask for approval。

独立子代理复审实现提交 `ea7eee5d`，重新执行初始化、真实 Web 输入框和工具调度的 96 项测试，全部通过。全仓 Vitest 在最终实现上通过 9,997 项，跳过 28 项，失败 0 项。构建、类型检查和 ESLint 均通过，ESLint 有警告。另行启动的 Snapshot 外部模型 API 测试因缺少测试模型密钥按配置跳过。

Pi 已按指定的 `magpie/auto/gemini-4-neon` 和 `high` 发起只读审查。首次调用返回 HTTP 429，提供商提示周额度不包含该模型。按相同模型重试时返回 HTTP 404，路由已无法找到该模型。两次都没有取得模型审查意见。

随后按用户指定，改用 Pi 的 `opencode/gemini-4-argon`（high）复审 `745c2754..6ddec1d0`。它检查了工具审批使用的会话 ID、草稿首发与重连、会话设置的保存与恢复，以及 Web 和 TUI 的权限卡片、Shift+Tab 和 Status。结论为通过，没有提出需要在合并前修复的问题。本轮重新运行初始化、工具调度和 Web 输入框的 96 项测试，全部通过。

## 权限名称复验

首次验收时，Web 和终端的 Status 使用了缩写。修正后，在内置浏览器打开权限卡片，选中 Ask for approval，再打开 `/status`，两处都显示完整名称。输入框的无障碍标签也读作 Ask for approval。终端 Status 和输入框底部的显示已通过渲染及交互测试。此次运行的 486 项相关测试全部通过。
