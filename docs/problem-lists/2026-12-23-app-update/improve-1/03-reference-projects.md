# 03 参考项目

> 2026-12-23 查阅 `code-cli/` 下的本地源码。

## 3.1 做法对比

| 项目 | 更新方式 | 用户操作 | 停止任务 |
|---|---|---|---|
| deepseek-harness（`bb6cdc38265`） | electron-updater，`autoDownload` 和 `autoInstallOnAppQuit` 都关闭 | 确认下载，完成后再确认重启 | 先锁定新请求、停掉后台，再调用 `quitAndInstall` |
| kimi-code（`bf438aa5bb`） | electron-updater，启动 10 秒后检查，之后每 4 小时一次 | 侧栏入口打开更新对话框，设置里有手动检查和自动下载开关 | 确认后做清理，再安装 |
| ZCode（`82a618d4`） | electron-updater，自家服务端下发清单 | 独立更新窗口，关闭窗口不取消下载 | 有任务时先提示会中断 |
| opencode（`6eb077c8f8`） | 桌面端已从 Electron 换成 Rust 实现，自写更新器 | 后台更新 | DEB 和 RPM 只跳转下载 |

## 3.2 采用

| 来源 | 做法 | 在本项目的用法 |
|---|---|---|
| deepseek-harness | 停掉后台成功后才调用安装 | 直接采用，解决 P7 |
| deepseek-harness | 关闭“退出时自动安装” | 直接采用。App 和 CLI 要按固定顺序升级，不能在退出时悄悄安装 |
| kimi-code | 检查时机，侧栏加设置两个入口 | 采用时机和位置。侧栏用普通文字行，不用胶囊按钮 |
| ZCode | 独立更新窗口 | 采用。它不依赖后台服务，启动失败时也能用 |
| ZCode | 停止后台后安装失败，就重启整个 App | 直接采用，不在失效的窗口里恢复 |

## 3.3 不采用

| 来源 | 做法 | 原因 |
|---|---|---|
| ZCode、kimi-code | 灰度、多渠道、服务端清单 | 没有对应的服务端和需求 |
| kimi-code | 退出时自动安装 | 会跳过 CLI 同步，Ubuntu 上还会突然弹出密码框 |
| deepseek-harness | 停止正在运行的任务后升级 | 现有规则是有任务就不退出，保持一致 |
| opencode | 自写更新器和差量补丁 | electron-updater 已够用 |
| opencode | DEB 跳转下载 | 用户要求三个平台都在应用内升级，electron-updater 也支持 DEB |

## 3.4 留作后续参考

deepseek-harness 可以从 App 里安装 `dsh` 命令，命令直接使用 App 自带的运行时（`apps/desktop/README.md` 的 “Manage dsh Command…”）。这样命令行和 App 永远是同一版本，从根本上避免 P4 和 P5。它要处理 PATH、已有安装和卸载，范围比本轮大，列为后续候选。
