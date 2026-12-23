# 01 现状与问题分析

> 分析基线：标签 `v0.1.25`（`5214d2b2`），2026-12-23。App 路径均相对于该版本。

## 1.1 问题陈述

| 编号 | 问题 | 影响 |
|---|---|---|
| P1 | App 没有检查、下载和安装更新的代码 | 用户只能自己去 GitHub 下载 |
| P2 | Release 没有更新清单 | 更新器无法知道有新版本 |
| P3 | macOS 使用临时签名（ad hoc） | 系统更新组件拒绝安装下一版 |
| P4 | App 先升级并修改数据库后，旧 CLI 拒绝启动 | 终端版和 Web 暂时不可用 |
| P5 | CLI 先升级并修改数据库后，旧 App 启动失败并退出 | 用户进不了 App，也就到不了任何放在 Web 页面里的升级入口 |
| P6 | `ohbaby update` 会停掉 App 的后台服务 | 正在使用的 App 报错退出 |
| P7 | 更新器先启动安装程序，再退出 App | App 有任务时会拒绝退出，与安装程序冲突 |

## 1.2 App 现状

**目标与职责。** App 是 Electron 外壳，窗口加载本机 `ohbaby serve` 提供的 Web 页面（`apps/ohbaby-desktop/src/main.cjs`、`runtime.cjs`）。README 写明首版由用户手动下载更新。

**架构。** 主进程是几个 CommonJS 文件，没有运行时依赖。后台服务是 App 启动的子进程，运行安装包自带的 CLI。启动它时设置了 `OHBABY_NO_UPDATE_CHECK=1`，所以 App 里不会出现 CLI 的升级提示。

**退出流程。** `main.cjs` 在 `before-quit` 里先阻止退出，请求后台服务在空闲时停止。服务有任务或终端时返回 409，App 弹窗说明并继续运行。`stop()` 在 409、服务以非 0 退出、10 秒内没有退出这三种情况下都返回 `false`，调用方分不清服务是否还在运行。

electron-updater 的 `quitAndInstall` 在 Windows 和 Linux 上先启动安装程序，再调用 `app.quit()`（6.8.9 的 `BaseUpdater.js`）。直接调用时，安装程序已经开始运行，App 却可能拒绝退出。这就是 P7。

**启动失败。** `main.cjs` 的 `reportError` 显示一个错误框，然后退出。没有重试，也没有升级入口。macOS 点击程序坞图标的处理要等服务启动成功后才注册。

**界面入口。** Windows 和 Linux 调用了 `Menu.setApplicationMenu(null)`，没有菜单栏。设置的 About 页只显示版本和目录（`apps/ohbaby-web/src/ui/settings/AboutSection.tsx`）。桌面桥 `window.ohbabyDesktop` 目前只有 `browser`。

## 1.3 打包与发布现状

- `electron-builder.config.cjs` 设置了 `publish: null`，因此不生成 `latest*.yml`，安装包里也没有 `app-update.yml`。
- v0.1.25 的 Release 有 5 个安装包和 `SHA256SUMS`。实测请求 `latest.yml` 和 `latest-mac.yml` 都返回 404。
- `desktop.yml` 只构建候选包，不创建 Release。
- `mac.identity` 是 `"-"`，即临时签名。

## 1.4 macOS 签名实测

macOS 更新时，系统组件 Squirrel.Mac 会检查新版本是否满足旧版本的“指定要求”（designated requirement）。

| 签名方式 | 指定要求 | 能否更新 |
|---|---|---|
| 临时签名 | 当前这次构建的 `cdhash` | 不能，每次构建都不同 |
| 自签名证书 | 应用 ID 加证书指纹 | 能，只要一直用同一张证书 |

2026-12-23 在 macOS 27.2 上用 Electron 45.8.2 做了两组最小程序，从本地地址把 1.0.0 更新到 2.0.0：

- 临时签名组报错 `code failed to satisfy specified code requirement(s)`，仍是 1.0.0。
- 自签名组完成替换，并自动以 2.0.0 重新启动。证书没有加入系统信任。

**这次实测没有覆盖**：完整的 ohbaby App、electron-updater 的封装层、从浏览器下载并带隔离标记的安装包。这些放进 04 的真机验收。

还有一个打包限制：electron-builder 26.15.3 用 `security find-identity -v` 查找证书（`macCodeSign.js`），这条命令只列出受信任的证书。自签名证书不受信任时会找不到，而且**只跳过签名，不一定让打包失败**。

## 1.5 App 与 CLI 的版本配合

**数据库保护。** 程序发现数据库里有自己不认识的迁移时，抛出 `DatabaseNewerThanProgramError`，拒绝启动（`packages/ohbaby-agent/src/services/database/index.ts`）。提示是“Run ohbaby update to continue”。

- 对 CLI 用户，这条提示正确，照做就能恢复（P4）。
- 对 App 用户，这条命令升级不了 App（P5）。

App 目前也无法可靠识别这种失败：CLI 对它返回普通失败码 1，App 只拿到一段错误文字（`packages/ohbaby-cli/src/bin.ts`、`runtime.cjs` 的 `launch`）。

**升级前检查。** `runUpgradePreflight` 发现后台服务在运行，就请求它在空闲时停止（`packages/ohbaby-cli/src/update/preflight.ts`）。状态文件里有 `desktop` 标记，但 `preflight.ts` 和 `daemon/stop.ts` 都没有读取它。

因此，App 空闲时运行 `ohbaby update`，App 的服务会被停掉，App 随即报“The ohbaby service exited.”并退出。TUI 启动时的自动升级走同一段检查。这违反了 CLI 升级议题的约定：不能停掉 App 的后端。卸载命令共用这段检查，也有同样的问题。

Windows 上的 npm 版 CLI 情况不同。它会先检查有没有其他 ohbaby 进程，只按进程名判断（`packages/ohbaby-cli/src/update/windows-processes.ts`）。App 的进程也叫 `ohbaby.exe`，所以只要 App 开着，升级就会被拒绝。这避免了停掉 App 的服务，但也意味着 **App 自己去调用 `ohbaby update` 同样会被拒绝**。

**多份 CLI。** 一台电脑可能同时有脚本安装和 npm 安装的 CLI，规划时所用的开发机就有两份。

## 1.6 测试现状

App 有运行时、PATH 和浏览器策略的单元测试，也有冒烟测试和 App 与 Web 切换测试。CI 会实际安装 DEB 并打开窗口。没有任何从旧版升级到新版的测试。

## 1.7 SWE 审视

- **复杂度应放在一处。** 更新状态只应由主进程持有，Web 页面只显示和转发点击。
- **复用已有边界。** “是否可以停止服务”已有 `service.stop()`，“如何升级 CLI”已有 `ohbaby update`。App 不应重写这两件事。
- **不可逆的决定有两个。** 一是签名证书，换证书后已安装的 App 无法自动更新；二是数据库迁移，执行后旧版本不能再打开。
