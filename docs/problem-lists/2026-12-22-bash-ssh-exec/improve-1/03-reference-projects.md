# 参考实现

- Pi `e5f16d57a` 的 `packages/env/daemon/src/exec.rs` 分开跟踪退出状态和两个输出流，并限制主进程退出后等待管道的时间。ohbaby 也要处理占用管道的后代，另需处理已重定向输出的受管后代。
- Codex `8b7448bd14` 的 `codex-rs/utils/pty/src/pipe.rs` 与 `process_group.rs` 按原进程组处理停止。ohbaby 沿用现有本机进程组和 Windows Job 实现，无需移植终端或引入新依赖。
