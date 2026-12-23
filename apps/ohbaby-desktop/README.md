# ohbaby Desktop 开发版

桌面版支持 Windows、macOS 和 Linux 的构建，复用 `ohbaby-web` 和本机 `ohbaby serve`，新增只供用户手动操作的右栏浏览器。

## 本地运行

在仓库根目录使用 Node.js 24 及以上版本和仓库指定的 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm desktop:dev
```

第一次启动会下载 Electron。改动 Web、CLI 或服务端后，退出开发版再运行 `pnpm desktop:dev` 重新构建。只改了桌面端代码或要打开已有构建时，使用 `pnpm desktop:start`。Windows 和 Linux 关闭最后一个窗口即退出。macOS 关闭窗口后应用仍在运行，请用 `⌘Q` 退出。

## 和 Web 共享数据

桌面开发版和 `ohbaby serve` 默认共用同一台机器、同一用户的配置、会话数据库和工作区存储。Windows 默认配置在 `%USERPROFILE%\.ohbaby`，数据库在 `%LOCALAPPDATA%\ohbaby\ohbaby.db`。原有 `runtime-dev` 目录会保留，桌面端不再默认使用它，也不会自动合并两份历史记录。

同一配置目录只允许一个 daemon。**App 和 Web 二选一**，TUI 在自己的进程内运行，可与其中任一端并用。同一会话同时只能运行一个请求。两端各有自己的客户端 ID、草稿、界面偏好和登录存储。

- 从 App 切到 Web 时，先退出 App，再在终端运行 `ohbaby serve`。日常使用桌面版无需单独启动 Web。
- 从 Web 切到 App 时，关闭浏览器标签页不会结束 daemon。先用 `ohbaby serve stop` 停止服务，再启动 App。可用 `ohbaby serve status` 检查服务状态。
- App 自行启动本地服务。主窗口加载页面及静态资源时附带只在本次启动有效的凭据。普通浏览器直接访问这个端口会收到 403。仓库版 CLI 会拒绝在此时启动 Web。
- 切换后，在相同工作区打开原会话即可继续聊天。App 退出时会检查服务是否空闲，有任务或终端时会保留窗口，待任务完成并关闭终端后可以重试。

自定义环境沿用 CLI 的 `OHBABY_HOME`、`OHBABY_DB_PATH`、`OHBABY_STORAGE_ROOT`。仅更换配置目录不会隔离数据库。手动测试时请同时设置以上三个变量，并使用独立目录。已启动的服务使用它启动时的环境。

## 右栏浏览器

点击右上角的侧栏图标，选择 **Browser**。已有标签时从 **＋ → Browser** 新建。可输入完整 HTTP(S) 地址、域名或 `localhost:3000`，按回车访问。工具栏支持后退、前进、刷新、停止和在系统浏览器中打开。地址栏不发送搜索请求。

- 每个标签对应一个独立网页。切换、收起和展开保留页面，关闭标签或重新加载主界面会销毁页面。桌面浏览器标签共享独立的网站存储，持久 Cookie 可跨重启保留，不会导入系统浏览器的账号。
- 只有可信主窗口加载 [preload](src/preload.cjs)。第三方网页在独立分区中运行，不注入桌面接口。浏览器保留本机 ohbaby 服务的端口，禁止网页通过其他主机名访问该端口。相同端口的其他服务也会被拦截。
- 当前不支持下载、设备授权及依赖独立弹窗的登录流程。普通新窗口链接在当前网页内打开，必要时可转到系统浏览器。聊天中的普通外链沿用系统浏览器。
- 管理页面的 [主进程模块](src/browser.cjs) 按窗口和标签 ID 管理生命周期。[Web 接口](../ohbaby-web/src/ohbaby-desktop.d.ts) 仅提供手动导航、布局与状态通知。未开放调试端口、网页读取或 Agent 操控。后续驱动选择见[调研记录](../../docs/problem-lists/2026-11-21-app-packaging/improve-1/01-browser-research.md)。

## 验证

```sh
pnpm desktop:test
pnpm exec vitest run apps/ohbaby-web/src/ui/side-panel
pnpm desktop:e2e
```

最后一项需要已构建的 CLI 和可显示窗口的桌面环境。它会创建临时配置、独立数据库及本地模拟模型，按 App → Web → App 的顺序重启服务并验证互斥。需要对照已安装的同版本 CLI 时，可将 `OHBABY_TEST_WEB_CLI` 设置为该 CLI 的包目录（包含 `package.json`、`dist/bin.js` 和 `dist/web`），仅 Web 阶段使用它。

测试会验证内置浏览器与主界面的隔离、客户端身份、流式对话、跨端续聊与重命名、数据库落盘、搜索、HTML 与 JSONL 导出、侧聊、归档和恢复、设置、双工作区文件预览、终端回显和退出清理。Web 对照窗口不加载桌面桥。测试不会向真实模型发送消息。

退出时只关闭本次启动且空闲的服务。Mac 和 Linux 安装版启动时会从登录 Shell 补充 PATH，以便从图形桌面打开 App 时也能找到终端工具。

## 构建安装包

[桌面候选包工作流](../../.github/workflows/desktop.yml) 只生成和测试候选包，不创建 Release，不发布 npm。首版目标为 v0.1.25。各平台使用同一份含四个远端程序的 Exec 压缩包，版本规则见[执行器发行方案](../../docs/plans/2026-12-22-ohbaby-exec-release.md#07-b版本和-npm-包)。

| 目标 | 文件 | 后端运行方式 |
| --- | --- | --- |
| macOS ARM64 | DMG 和 ZIP | Electron 的 Node 模式，使用临时签名，未经 Apple 公证 |
| Windows x64 | NSIS EXE | Electron 的 Node 模式，暂无发布者证书 |
| Ubuntu x64、ARM64 | 每种架构一个 DEB | 内置独立 Node 24，避免 Electron 与 sharp 的 GLib 冲突 |

在对应架构的系统上使用官方 Node 24 和 pnpm 9.15.0。Linux 使用带有 LICENSE 的官方 Node 发行目录，打包机还需要 xz 和 binutils。先下载本次验证通过的 `ohbaby-exec-full`，或从 npm 取得指定旧版的原包。用绝对路径传入压缩包。

```sh
pnpm install --frozen-lockfile
export OHBABY_EXEC_TARBALL="$PWD/candidate/ohbaby-exec-$(node -p "require('./packages/ohbaby-exec/package.json').version").tgz"
pnpm desktop:dist
```

成品位于 `apps/ohbaby-desktop/dist/installers/`。打包会校验版本、目标架构和四个文件的 SHA-256。Mac 签名时保留 Exec 原始字节。Linux 安装命令为 `ohbaby-desktop`，不覆盖 CLI 的 `ohbaby`。首版由用户手动下载更新。下载页面需说明签名状态和系统可能显示的提示，并提供安装包校验值。

正式发布前，先用工作流中的 `test/packaged.cjs` 从成品运行图片处理、终端模块、搜索和服务启停检查。再从实际安装的 App 启动图形窗口，检查右栏、真实终端、SSH、退出和卸载。Ubuntu 需实装 DEB 验证沙箱，不能只用解压测试代替。所有目标通过后再发布同一份 Exec、五个 JS 包和桌面附件。

## 在 Mac 上验收开发分支

在 Mac 图形桌面的终端中进入包含桌面版的工作树。使用 Node.js 24 或更高版本和 pnpm 9.15.0，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter ohbaby-cli build
pnpm desktop:test
pnpm desktop:e2e
pnpm desktop:start
```

1. 在 App 右栏打开两个 Browser 标签。切换标签、收起侧栏、调整窗口大小，检查页面是否保留，弹出菜单是否被网页遮挡。
2. 在 App 中新建会话，发送一个便于辨认的校验词。用 `⌘Q` 退出，运行 `node packages/ohbaby-cli/dist/bin.js serve` 启动同一分支的 Web。选择相同工作区，搜索校验词并续聊。
3. 在另一个终端的仓库根目录运行 `node packages/ohbaby-cli/dist/bin.js serve stop`，再运行 `pnpm desktop:start`，确认能看到 Web 的回复。

自动化用例使用本地模拟模型。手动续聊需要 Mac 上可用的模型。每台机器的 App 与 Web 共用本机数据，拉取分支不会同步其他机器的会话、密钥或浏览器登录状态。
