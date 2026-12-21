# ohbaby Desktop 开发版

Windows x64 先行，macOS 待验证。第一阶段在桌面端复用 `ohbaby-web` 和本机 `ohbaby serve`，新增只供用户手动操作的右栏浏览器。

## 本地运行

在仓库根目录使用 Node.js 24 及以上版本和仓库指定的 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm desktop:dev
```

第一次启动会下载 Electron。改动 Web、CLI 或服务端后，退出开发版再运行 `pnpm desktop:dev` 重新构建。只改了桌面端代码或要打开已有构建时，使用 `pnpm desktop:start`。Windows 关闭最后一个窗口即退出。macOS 关闭窗口后应用仍在运行，请用 `⌘Q` 退出。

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

开发版通过 Electron 的 Node 运行模式启动仓库内的 CLI 构建产物。退出时仅尝试关闭本次启动且空闲的服务。正式安装包所需的运行时资源、签名、更新及 Mac 验证留待打包阶段。

## 在 Mac 上验收开发分支

在 Mac 图形桌面的终端中切到 `codex/desktop-electron` 分支。使用 Node.js 24 或更高版本和 pnpm 9.15.0，在仓库根目录执行以下命令。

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
