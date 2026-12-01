# Non-Functional Constraints（非功能约束）

> 前置文档：[goals-duty.md](goals-duty.md)、[architecture.md](architecture.md)、[dfd-interface.md](dfd-interface.md)

## 1. 安全约束（硬底线）

1. **禁止信任客户端绝对路径**：所有接口只接收 `{ sessionId, root, path }`，物理根永远由服务端从经过校验的会话记录推导。
2. **句柄化防 TOCTOU 与双区差异化软链接防护**：
   - 文本预览、图片预览与文件下载统一通过 `PathGuard` 获取**已验证的打开 `FileHandle` + 元数据**（支持平台上使用 `O_NOFOLLOW | O_NONBLOCK`、校验普通文件、打开前后比对 `dev/ino`、有界读取防读取中文件增长），绝不把校验路径与打开文件拆成两步；目录枚举在交付前复验目录身份；外部 GUI 与 OS watcher 仅能传路径，须紧邻交接前复验并明示外部进程二次解析路径的残余竞态。
   - `root = "session"`：从规范 `OHBABY_HOME` 以下逐级拒绝重定向，列表跳过软链条目，直接访问软链返回 403。
   - `root = "workspace"`：`readdir` 阶段允许列出软链接条目（适配 `pnpm` 等项目的 `node_modules`），但读取/下载/watch/open 前要求解析后的目标严格位于 `canonicalWorkspaceRoot` 内（按路径边界前缀校验，防止 `/repo-a` 误放行 `/repo-a-secret`）。
3. **预览与下载安全防护**：
   - 图片预览仅认按文件头魔数识别的白名单栅格图（PNG / JPEG / GIF / WebP），**SVG 与 HTML 强制归类为 `text` 源码预览**，杜绝同源 `blob:` 页面读取首页内联 Bearer token 调终端 RCE；
   - `download=1` 走认证 `fetch`，设硬上限 `200 MiB`（预检超限返回 `413 DOWNLOAD_TOO_LARGE`），以打开句柄初始大小限定发送长度（不追读尾部，意外 EOF 或撤销时中止流并关闭句柄），固定 `application/octet-stream` 与 RFC 5987 附件名；全部响应保留 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，CORS 显式暴露 `X-Ohbaby-File-Generation`、`X-Ohbaby-File-Size`、`X-Ohbaby-File-Mtime`、`Content-Disposition` 并为受信开发 Origin 预检允许 `Authorization`、`x-ohbaby-directory`、`x-ohbaby-directory-encoding`、`x-ohbaby-client-id`；严禁把长期 Bearer token 放入 URL。 本地前端开发时可用 `OHBABY_WEB_DEV_ORIGIN=http://localhost:5173` 指定开发服务器。命令安装版使用同源网页。
4. **外部打开防命令注入与本地门禁**：
   - 仅允许白名单枚举 `"vscode" | "grok-build" | "reveal"`；
   - 一律使用 `child_process.spawn` / `execFile` 且显式传入 `{ shell: false }`，服务端保存经验证的实际可启动绝对路径（客户端仅接收 `{ id, label }` 与可空 `revealLabel: string | null`；Windows 仅有 `.cmd` 必须解析并验证对应 `.exe`，否则隐藏）：直接调用 `code` / `cursor` 原生二进制时在路径前加 `--` 防止参数注入；macOS `open -a` 以 `/` 开头的规范绝对路径传参（不使用 `--`）；Windows 调 `explorer.exe /select,<path>` 时须拒绝 `"` 及控制字符并以 `windowsVerbatimArguments: true` 传参（如 `'/select,"<path>"'`）；直接启动编辑器或文件管理器时，收到 `spawn` 即可返回。macOS 使用 `/usr/bin/open` 时，等它以状态码 0 退出，确认系统已接收打开请求。交接失败返回 `400 OPEN_TARGET_UNAVAILABLE`，下次查询会重新探测应用。
   - 全局 `GET /v1/files/open-targets` 与会话 `POST /v1/sessions/:sessionId/files/open` 共享同一本地门禁，对齐 `terminals.ts` 的 `isLoopbackHost(options.host)` + Bearer 鉴权（**有效凭据但非回环监听统一返回 `403`**，区别于缺应用的 `400 OPEN_TARGET_UNAVAILABLE`，不轻信 `Host` 头或转发头），且 `open` 在所有异步探测完成后、紧邻 `spawn` 前复验会话绑定。
5. **隐私与隔离**：`root = "session"` 严禁越级访问 `~/.ohbaby/sessions/<ownerId>/` 下的 `subagents/`、`tool-results/` 或其他会话目录。

## 2. 性能与资源上限

1. **单目录条目上限与 I/O 控制**：`2_000` 限制输出条目与元数据查询规模（目录优先、忽略大小写自然排序，相等时按原始名称作最终平局比较，超限标记 `truncated: true`；如进一步限制超大目录名称缓冲可采用流式枚举 + 有界候选集）；仅对入选项执行有限并发的必要 `lstat`/链接分类并支持 `AbortSignal` 取消，跳过平台存在但协议禁止的名称。
2. **文件预览与下载大小上限**：延续既有单文件文本预览上限 **`1 MiB`**（严格 UTF-8、含读取中增长保护）与栅格图片预览上限 **`10 MiB`**，超限返回 `too-large`；`download=1` 上限 **`200 MiB`**，超限返回 `413 DOWNLOAD_TOO_LARGE` 并引导在外部文件管理器打开。
3. **监听句柄上限与防抖**：
   - 强制 `recursive: false`，严禁对工作区递归 watch；
   - 单客户端最多同时监听 `64` 个目录（超限整批返回 `400 WATCH_LIMIT_EXCEEDED` 并保留上次成功集合）；服务端按 `canonicalDirPath` 共享 watcher；
   - 每个目录独立防抖 `150–250 ms`（高爆发写入设最大等待 `1_000 ms` 强制刷出一次），避免 `git checkout` / `pnpm install` 造成 SSE 风暴。

## 3. 可靠性与容错

1. **禁止未捕获 watcher 异常与目录替换复验**：同步创建 `fs.watch` 抛错与异步 `'error'` 监听均须捕获；收到 `rename`、无 `filename`、`'error'` 或刷新时复验被监听目录身份（防 Linux/macOS 在目录 `rename` 后同名重建仍死盯旧 inode，兼顾 Windows 删除报 `EPERM`），关闭失效句柄并只为仍在当前代次的期望订阅做有界退避重装。成功恢复后给每个有效订阅者发一次该目录的通知；订阅取消即停止对应重试。
2. **原子覆盖写容错**：通过“监听预览文件父目录”绕开 Linux `inotify` 跟踪旧 inode 失效问题；同时接受 `filename` 为 `null` 的情况，统一做目录级失效通知。
3. **最后连接彻底过期才回收**：接入 `DaemonSseHub` 的“该 `clientId` 全部连接彻底过期”回调（而非单条连接关闭即触发的 `onClientDisconnected`），同 ID 快速重连自动取消回收，确保双连接不误杀、真断线零孤儿 watcher。
4. **优雅停机**：`FileWatchManager.dispose()` 接入实例销毁流程，独立关停所有防抖定时器与 `FSWatcher`。

## 4. 跨平台兼容约束

| 能力 | macOS (`darwin`) | Windows (`win32`) | Linux (`linux`) |
|---|---|---|---|
| 探测 VS Code | `/Applications/Visual Studio Code.app`、`~/Applications/Visual Studio Code.app` 或 `PATH` 中原生 `code` | `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`、`%ProgramFiles%\Microsoft VS Code\Code.exe`（若 `PATH` 仅命中 `code.cmd`，须解析并验证实际 `.exe`，找不到则隐藏） | `PATH` 中可执行的 `code` 绝对路径 |
| 探测 Grok Build（原 Cursor，2026-11 改名） | 先找 `Grok Build.app`，再找旧名 `Cursor.app`（就地更新的安装仍是旧包名），均查 `/Applications` 与 `~/Applications`；都没有时用 `PATH` 中原生 `cursor` | `%LOCALAPPDATA%\Programs\cursor\Cursor.exe`、`%ProgramFiles%\cursor\Cursor.exe`（若 `PATH` 仅命中 `cursor.cmd`，须解析并验证实际 `.exe`，找不到则隐藏） | `PATH` 中可执行的 `cursor` 绝对路径 |
| 打开编辑器 | 优先 `open -a "Visual Studio Code" <path>` / `open -a <探测到的 Grok Build.app 或 Cursor.app> <path>`（或原生可执行文件 + `--`） | 直接启动探测验证过的原生 `Code.exe` / `Cursor.exe` + `--`（严格 `shell: false`，禁直接起 `.cmd`） | 直接启动探测到的绝对路径可执行文件 + `--` |
| 定位文件管理器 | `open -R <path>`（文件） / `open <path>`（目录），标签 `Show in Finder` | `explorer.exe /select,"<path>"`（文件，拒 `"`/控制字符 + `windowsVerbatimArguments: true`）/ `explorer.exe <path>`（目录），标签 `Show in Explorer` | `xdg-open <parentDir>`（校验桌面可用性），标签 `Open Containing Folder` |
| 路径比较与非法校验 | `fs.realpath` 处理符号链接（`/var` → `/private/var`）与分卷大小写 | 拒绝反斜杠、盘符相对路径、UNC/设备路径、保留名、ADS、尾点尾空格；比较键与展示路径分离 | 严格大小写敏感比较；一次解码保留字面 `%` |
