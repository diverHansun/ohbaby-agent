# 第一轮验收记录

2026-12-22，在 macOS ARM64 和 Node.js 24.20.0 上对照 `cafefc46` 与本轮差异验收。**本机验收通过，Windows 真机仍待复测。**

## 实施结果

- B1、B2 先在旧实现失败。主进程退出 0 后，重定向的子进程仍占用名额。另一个主进程退出 7 后，持有输出管道的子进程让结果变成超时。改后两项均通过，后台首次通知已带清理事实，另一任务继续运行。
- B3、B4 覆盖慢过滤器、短暂探测失败、持续未知、迟到确认、输出上限、主动停止和两种转后台。主进程退出后先给后代 50 毫秒自行结束。管道未关闭或探测仍不确定时，再用一次输出等待时间，默认 1 秒。中途达到输出上限就提前停止等待。终止仍在输出的后代时保留已收到的尾部内容，同时标明输出可能不完整。
- B5 前台提示和后台通知都区分发出停止信号与确认清理完成。验证了关停与输出关闭交错时不会吞掉后台通知。`terminatedChildren` 记录已发信号的事实，不能单凭它判定进程树已清空。

## 检查与限制

Vitest 在 `packages/ohbaby-agent/src/` 下运行 `shell-jobs/`、`shell/`、`tools/bash`、`tools/task`、`execution/`、`services/database/`、`core/tool-scheduler/`、`core/context/tool-metadata-projection`、`tools/files.scheduler`。54 个文件共 908 项通过，3 个平台限定文件的 8 项跳过。改动文件 ESLint 无错误，`pnpm typecheck` 通过。Windows Job 的模拟用例已跑，不能替代 Windows 上的真实进程测试。

`shell-jobs/registry.ts` 负责结果和清理时序，`execution/local-process.ts` 与 `shell/process.ts` 只报告实际发出的信号。`tools/bash.ts`、`shell-jobs/notice.ts` 分别处理说明和通知。沿用原有进程组、Job、任务状态和资源租约，不引入新服务。

后台通知可能跨重启生成，因此给 `shell_job` 增加 `terminated_children` 列。迁移 `038_shell_job_terminated_children` 在临时库验证了旧值默认 false、更新与重开，未迁移个人数据库。旧版会拒绝打开升级后的数据库，部署前须另存升级前备份，回退时还原。

保留 [Windows 原生能力缺失时的约定](../../../shell/2026-11-15-windows-compatibility/improve-1/00-discussion.md)。若无法接管进程，显示 `native-unavailable`，禁止凭已退出的 PID 杀进程。未确认清理会保护同一来源的资源，必要时重启宿主后再放弃跟踪。
