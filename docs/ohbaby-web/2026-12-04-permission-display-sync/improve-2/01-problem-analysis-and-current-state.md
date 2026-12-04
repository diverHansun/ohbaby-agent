# 哪里还把两件事写在一起

核心求值器已经按工具类型、会话规则和权限级别判断审批。mode 仍放在权限状态类型和调度器的准入快照里，模式提醒也从权限对象取值。CLI 启动选项还可能替用户把另一个字段补成默认值。这些地方会使普通模式切换看起来像一次权限更新。见[权限求值](../../../../packages/ohbaby-agent/src/permission/evaluator.ts)、[权限类型](../../../../packages/ohbaby-agent/src/permission/types.ts)、[模式提醒](../../../../packages/ohbaby-agent/src/services/reminder/mode.ts)和[CLI 入口](../../../../packages/ohbaby-cli/src/bin.ts)。

Web 输入框已经监听 Shift+Tab，但它通过设置权限的回调提交 mode。Web Status 和 TUI 的文本、弹窗渲染又把 mode 与 level 拼成同一行。桌面卡片已有两个选项和完全访问确认。窄屏 More 现在把权限画成一个开关；第二阶段从这里打开同样的两项选择。TUI 的 Shift+Tab 内部仍发 permission.toggle-mode，需对齐模式入口。[Web 输入框](../../../../apps/ohbaby-web/src/ui/composer/Composer.tsx) · [Web Status](../../../../apps/ohbaby-web/src/ui/commands/slashCommands.ts) · [TUI 文本](../../../../packages/ohbaby-cli/src/tui/render/status-panel.ts) · [TUI 弹窗](../../../../packages/ohbaby-cli/src/tui/components/dialog/command-panel-manager.tsx)
