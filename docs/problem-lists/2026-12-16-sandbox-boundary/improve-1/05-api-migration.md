# 2B 执行接口迁移

包根和 sandbox 入口不再导出 SandboxAdapter、SandboxAdapterId、SandboxAdapterHandle、SandboxAdapterError、SandboxCreateOptions、AdapterRegistry 或 HostLocalAdapter。删除注册及 adapterId 参数。执行实现提供 ExecutionCapabilities，已有 WorkspaceFiles 实现须声明稳定的 id 和 paths（platform、home、caseSensitive）。同一文件系统跨目录、重连共用 id。本机 localExecution 使用 local，进程 isolation 为 none，无法限制运行中脚本的任意文件访问。

工具参数使用 resolveToolPath 展开用户目录，Shell 仅在解析语法时展开。resourcePath 只用于锁比较。显式目标须完整提供 fs、search 和 process，查询错误直接返回。
