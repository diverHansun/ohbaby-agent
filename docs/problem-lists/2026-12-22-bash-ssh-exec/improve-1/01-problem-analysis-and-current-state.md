# 基线与问题

基线为 `cafefc46`。以下路径相对 `packages/ohbaby-agent/src/`。

## 退出和输出

`execution/local-process.ts` 的 `localProcessHandle` 分别通知 exit 和 close。`shell-jobs/registry.ts` 的 `attach` 收到 exit 后只探测进程树，`finishOutput` 收到 close 就发布结果。子进程继承管道时，close 可能迟迟不来。它重定向输出时，任务又可能先报告成功，仍占用名额。

## 资源归属与证据

`shell/process.ts` 的 `killTree` 已经按子进程对象合并停止请求。Unix 用进程组，Windows 用作业对象。`ShellJobRegistry.terminate` 同时表达取消意图与物理停止，直接拿取消路径处理正常退出会改错状态。`shell-jobs/store.ts` 有退出码、输出完整性与清理状态，无法区分自行退出和工具干预。后台通知由 `shell-jobs/notice.ts` 根据持久化记录生成。

## 用户可见的差异

`tools/bash.ts` 支持直接和自动转后台。脚本自行启动后台服务并返回 0，不能证明服务仍在运行。`shell-jobs/registry.integration.test.ts` 的旧用例甚至要求重定向后的子进程继续占用容量，基线单跑通过。本轮要替换这条预期，同时验证异常清理时不会提前释放资源。
