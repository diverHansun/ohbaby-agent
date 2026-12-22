# 参考实现

- Pi `e5f16d57a` 的 `packages/coding-agent/src/core/tools/bash.ts` 用 `BashOperations` 区分本地 shell 和替换的执行后端。普通 ssh 调用沿用本地进程即可。
- DeepSeek Harness `bb6cdc38265` 的 `packages/experimental/exec-host/src/types.ts` 将通道认证和主机身份确认交给连接层。展示别名无法替代身份验证，Bash 也不接管信任配置。
