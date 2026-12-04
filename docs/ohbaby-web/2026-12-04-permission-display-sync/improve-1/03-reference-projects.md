# 参考实现与取舍

ohbaby 已经按会话保存模型等设置，也会把已提交的会话元数据发送给正在查看该会话的客户端。权限和模式适合走同一路径。这样刷新、双窗口同步和跨工作区恢复都可以复用已有机制。[会话记录](../../../../packages/ohbaby-agent/src/services/session/database-store.ts) · [会话变更投影](../../../../packages/ohbaby-agent/src/adapters/ui-state/source-session-projection.ts)

相邻的 Codex 仓库（`ec746e0366`）在 Status 和状态栏使用后端已确认的权限。这里借鉴的是“展示已经确认的值”。本项目已有工具审批、会话和两档权限，只需要把这些值接到正确的会话。[Codex Status](../../../../../codex/codex-rs/tui/src/chatwidget/status_controls.rs) · [Codex 状态栏](../../../../../codex/codex-rs/tui/src/chatwidget/statusline_state.rs)
