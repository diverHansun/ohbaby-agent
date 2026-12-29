# ohbaby Desktop 开发版

桌面版支持 Windows、macOS 和 Linux 的构建，复用 `ohbaby-web` 和本机 `ohbaby serve`，新增只供用户手动操作的右栏浏览器。

## 本地运行

在仓库根目录使用 Node.js 24 及以上版本和仓库指定的 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm desktop:dev
```

第一次启动会下载 Electron。改动 Web、CLI 或服务端后，退出开发版再运行 `pnpm desktop:dev` 重新构建。只改了桌面端代码或要打开已有构建时，使用 `pnpm desktop:start`。Windows 和 Linux 关闭主窗口时请求退出。macOS 点红色关闭按钮或按 `⌘W` 会隐藏主窗口，重新打开会保留草稿和终端。按 `⌘Q` 或从菜单退出才能结束 App。

## 和 Web 共享数据

桌面开发版和 `ohbaby serve` 默认共用同一台机器、同一用户的配置、会话数据库和工作区存储。Windows 默认配置在 `%USERPROFILE%\.ohbaby`，数据库在 `%LOCALAPPDATA%\ohbaby\ohbaby.db`。原有 `runtime-dev` 目录会保留，桌面端不再默认使用它，也不会自动合并两份历史记录。

同一配置目录只运行一个 daemon。App 和 Web 可以同时使用。默认 TUI 独立运行，实时协同使用远程 TUI。

- App 单独启动时不会打开浏览器。没有前台 `ohbaby serve` 时，退出 App 也会停止服务。有任务、内置终端、待处理交互或排队消息时，先确认影响。取消后可以继续工作。
- `ohbaby serve` 首次运行会开放 Web 和远程 TUI 接入。加 `--no-open` 可跳过打开浏览器。后续命令打印地址并退出。关闭浏览器或退出 App 都不会终止前台命令。
- 在前台命令按 Ctrl+C 会关闭 Web 和远程 TUI 接入。App 和已提交的任务继续运行。`ohbaby serve stop` 停止整个服务，存在 App、远程 TUI、任务或内置终端时须确认。
- 优先使用同版本。只有旧 CLI 的 `serve` 可以复用兼容的新版 daemon 打开 Web。界面和数据都由新版 daemon 提供。
- 同一会话有任务时，其他客户端可以查看和编辑草稿。主动退出后可立即接手，意外断线时给原客户端 5 秒重连。默认 TUI 不跨进程接管任务。

自定义环境沿用 CLI 的 `OHBABY_HOME`、`OHBABY_DB_PATH`、`OHBABY_STORAGE_ROOT`。仅更换配置目录不会隔离数据库。手动测试时请同时设置以上三个变量，并使用独立目录。已启动的服务使用它启动时的环境。

## 退出时如何处理后台工作

如果前台 `ohbaby serve` 仍在运行，退出 App 只会断开桌面连接，任务和内置终端继续运行。未发送草稿里的终端标签会丢失。升级前请先保存工作并关闭终端。如果已经找不到标签，可以在前台命令结束后重开 App，再正常退出并确认关闭终端。只有确实要停止整个服务时才运行 `ohbaby serve stop`，这会影响所有连接的客户端。

如果无法检查后台，可以重试或仅关闭 App。仅关闭 App 会断开桌面连接，后台任务可能继续运行。服务接受停止请求后，App 最多观察 12.5 秒。若提示仍有进程或未能确认清理，请检查后台工作再升级。

## 启动失败时怎么办

启动时会先显示一个本地窗口。包括 macOS 在内，关闭这个窗口会取消本次启动，不会强制停止后台服务。主界面出现后，关闭窗口按各平台的退出规则处理。

等了 45 秒仍未连上服务，可以点“重试”。点“退出”只结束这次启动，后台服务可能还在启动。

如果无法确认上次的服务是否退出，请先保存工作，等任务完成后退出原来的 App，或在运行 `ohbaby serve` 的终端按 Ctrl+C，再重试。Ctrl+C 会断开 Web 和远程 TUI 连接。找不到原来的窗口或终端时，可以保存工作后重启电脑。旧版本没有“重试”按钮，请重新打开 App。

如果仍然失败，请记下提示中的进程号、文件名和日志位置。不要删除或分享启动记录，里面可能有访问凭据。如果已经进入主界面，只看到上次清理未确认的提醒，请先查看任务状态，再决定是否重发。

Linux 内置终端需要 `procps` 提供的 `/bin/ps`。通过包管理器安装 DEB 时会一并安装该依赖。直接解压运行时，如果提示无法检查进程，请先安装 `procps`，再打开终端。

## 右栏浏览器

点击右上角的侧栏图标，选择 **Browser**。已有标签时从 **＋ → Browser** 新建。可输入完整 HTTP(S) 地址、域名或 `localhost:3000`，按回车访问。工具栏支持后退、前进、刷新、停止和在系统浏览器中打开。地址栏不发送搜索请求。

- 每个标签对应一个独立网页。切换、收起和展开保留页面，关闭标签或重新加载主界面会销毁页面。桌面浏览器标签共享独立的网站存储，持久 Cookie 可跨重启保留，不会导入系统浏览器的账号。
- 只有可信主窗口加载 [preload](src/preload.cjs)。第三方网页在独立分区中运行，不注入桌面接口。浏览器保留本机 ohbaby 服务的端口，禁止网页通过其他主机名访问该端口。相同端口的其他服务也会被拦截。
- 当前不支持下载、设备授权及依赖独立弹窗的登录流程。普通新窗口链接在当前网页内打开，必要时可转到系统浏览器。聊天中的普通外链沿用系统浏览器。
- 管理页面的 [主进程模块](src/browser.cjs) 按窗口和标签 ID 管理生命周期。[Web 接口](../ohbaby-web/src/ohbaby-desktop.d.ts) 仅提供手动导航、布局、状态通知，以及弹窗打开期间垫在原位的网页截图。未开放调试端口、网页读取或 Agent 操控。后续驱动选择见[调研记录](../../docs/problem-lists/2026-11-21-app-packaging/improve-1/01-browser-research.md)。

## 验证

```sh
pnpm desktop:test
pnpm exec vitest run apps/ohbaby-web/src/ui/side-panel
pnpm desktop:e2e
```

最后一项需要已构建的 CLI 和可显示窗口的桌面环境。它会创建临时配置、独立数据库及本地模拟模型，验证共享后台和更新窗口的交互。需要对照已安装的同版本 CLI 时，可将 `OHBABY_TEST_WEB_CLI` 设置为该 CLI 的包目录（包含 `package.json`、`dist/bin.js` 和 `dist/web`），仅 Web 阶段使用它。

测试会验证内置浏览器与主界面的隔离、客户端身份、流式对话、跨端续聊与重命名、数据库落盘、搜索、HTML 与 JSONL 导出、侧聊、归档和恢复、设置、双工作区文件预览、终端回显和退出清理。Web 对照窗口不加载桌面桥。测试不会向真实模型发送消息。

## 应用内更新

安装版在启动 10 秒后检查一次，之后每 4 小时检查一次。`OHBABY_NO_UPDATE_CHECK=1` 关闭定时检查。用户可在 Settings → About 手动检查。只有版本不一致时才显示终端 CLI 提示。macOS 和 Linux 从登录 Shell 读取 PATH，只用于当前进程及子进程。

点击 Update and restart 后开始下载。从 0.1.28 起，App 只协调 PATH 上第一份生效的 CLI。它必须由官方脚本安装、支持安装信息查询、与 App 使用同一数据目录且版本低于目标。未安装不补装，npm 全局安装只提示，来源未确认时只能选择仅更新 App。旧版发起的更新仍按旧规则处理。

下载 App 时同时准备所选的 CLI。桌面包先就绪时仍可继续工作。准备失败可单独重试，也可仅更新 App。等待过 CLI、重试过或下载时关过窗口，都需要再点一次重启。任务或内置终端仍在运行时不会强制安装。共享服务空闲时先确认断开连接，再停服并安装 App。

只有目标 App 首次启动才会尝试切换 CLI。复核失败或安装锁被占用时保留原 CLI，随后启动或复用共享服务。可在 Settings → About 查看修复方法。CLI 不反向更新 App。

如果这次停服无法确认清理结果，App 会保留已下载的安装包并中止安装。请检查任务和终端，再选择是否重新检查并更新。确认旧进程已退出且记录有效后，异常恢复只更新 App。需要更新 CLI 时请另行运行 `ohbaby update`。如果服务仍在运行或身份不明，请先从原入口退出，切勿按旧进程号强制结束程序。

## 构建安装包

[桌面候选包工作流](../../.github/workflows/desktop.yml) 只生成和测试候选包，不创建 Release，不发布 npm。各平台使用同一份含四个远端程序的 Exec 压缩包，版本规则见[执行器发行方案](../../docs/plans/2026-12-22-ohbaby-exec-release.md#07-b版本和-npm-包)。

从 v0.1.28 起，桌面安装包统一命名为 `ohbaby-agent-<版本>-<系统>-<架构>.<扩展名>`，例如 `ohbaby-agent-0.1.28-mac-arm64.dmg`。菜单和窗口标题沿用 `ohbaby agent`。

macOS 应用文件从 `ohbaby.app` 改为 `ohbaby-agent.app`。从旧版手动升级时，直接拖入新版可能会保留两份应用。请先退出旧版，将“应用程序”中的 `ohbaby.app` 移到废纸篓，再拖入新版。保留原有用户数据目录。

| 目标 | 文件 | 后端运行方式 |
| --- | --- | --- |
| macOS ARM64 | DMG 和 ZIP | Electron 的 Node 模式，开发包使用临时签名，正式更新包使用固定证书，未经 Apple 公证 |
| Windows x64 | NSIS EXE | Electron 的 Node 模式，暂无发布者证书 |
| Ubuntu x64、ARM64 | 每种架构一个 DEB | 内置独立 Node 24，避免 Electron 与 sharp 的 GLib 冲突 |

macOS 和 Windows 在 `app.asar` 旁放置独立的 `runtime.asar`。原生库、rg、终端辅助程序和远端执行器放在 `runtime.asar.unpacked`，系统可以直接执行。Linux 使用普通目录。三端都在构建时去掉类型声明和源映射，首次启动无需全量解压。

在对应架构的系统上使用官方 Node 24 和 pnpm 9.15.0。Linux 使用带有 LICENSE 的官方 Node 发行目录，打包机还需要 xz 和 binutils。先下载本次验证通过的 `ohbaby-exec-full`，或从 npm 取得指定旧版的原包。用绝对路径传入压缩包。

```sh
pnpm install --frozen-lockfile
export OHBABY_EXEC_TARBALL="$PWD/candidate/ohbaby-exec-$(node -p "require('./packages/ohbaby-exec/package.json').version").tgz"
pnpm desktop:dist
```

CI 在同一次构建中运行 `node scripts/pack-cli-release.mjs apps/ohbaby-desktop/dist/stage/node_modules apps/ohbaby-desktop/dist/installers`，生成该平台的独立 CLI 包。macOS 和 Linux 使用 tar.gz，Windows 使用 ZIP。汇总附件时加入同一提交的 `install.sh`、`install.ps1` 和 `SHA256SUMS`。这些 CLI 附件不写入桌面更新源。

成品位于 `apps/ohbaby-desktop/dist/installers/`。打包会校验版本、目标架构和四个文件的 SHA-256。Mac 签名时保留 Exec 原始字节。Linux 安装命令为 `ohbaby-desktop`，不覆盖 CLI 的 `ohbaby`。下载页面需说明签名状态和系统可能显示的提示，并提供安装包校验值。

生产构建从 GitHub Releases 读取更新。只在本地测试包构建时设置 `OHBABY_DESKTOP_TEST_FEED=http://127.0.0.1:端口/`，输出在 `dist/test-installers/`。运行中的 App 不读取这个变量。

正式候选包需要在工作流勾选 `release`，在 Actions secrets 配置 `CSC_LINK`（Base64 编码的加密 P12）与 `CSC_KEY_PASSWORD`，在变量中配置 `OHBABY_MAC_CERT_SHA1`（40 位无冒号指纹）。离线保管签名证书和密钥。临时签名的 macOS 包仅供开发。发布前在 macOS 上指定同一指纹，执行 `node scripts/check-desktop-release.mjs <草稿附件目录>`，核对清单、校验值和签名。

正式发布前，先用工作流中的 `test/packaged.cjs` 从成品运行图片处理、终端模块、搜索和服务启停检查。再从实际安装的 App 启动图形窗口，检查右栏、真实终端、SSH、退出和卸载。Ubuntu 需实装 DEB 验证沙箱，不能只用解压测试代替。所有目标通过后按[过渡和发布顺序](../../docs/problem-lists/2026-12-23-app-update/improve-2/02-optimization-plan-and-change-scope.md#5-发布和过渡)发布。先用临时 npm 标签发布 CLI，确认 GitHub Release 附件公开可取后再移动 npm 的 `latest`。

## 在 Mac 上验收开发分支

在 Mac 图形桌面的终端中进入包含桌面版的工作树。使用 Node.js 24 或更高版本和 pnpm 9.15.0，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter ohbaby-cli build
pnpm desktop:test
pnpm desktop:e2e
pnpm desktop:start
```

1. 在 App 右栏打开两个 Browser 标签。切换标签、收起侧栏、调整窗口大小，检查页面是否保留，弹出菜单是否被网页遮挡，以及菜单或弹窗打开时网页区域是否仍显示原画面。
2. 在 App 中新建会话，发送一个便于辨认的校验词。保持 App 打开，运行 `node packages/ohbaby-cli/dist/bin.js serve` 启动同一分支的 Web。选择相同工作区，搜索校验词并续聊。
3. 在启动 Web 的终端按 Ctrl+C，确认 Web 断开且 App 仍能查看回复。

自动化用例使用本地模拟模型。手动续聊需要 Mac 上可用的模型。每台机器的 App 与 Web 共用本机数据，拉取分支不会同步其他机器的会话、密钥或浏览器登录状态。
