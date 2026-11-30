# 4. 测试与验收

> 本文对应 [02](02-optimization-plan-and-change-scope.md) 的 Stage 1、Stage 2。测试放在被测文件旁边，按仓库现有命名：纯逻辑写 `*.unit.test.ts`，组件写 `*.unit.test.tsx`，跨组件或跨进程写 `*.integration.test.ts(x)`。用根目录的 `pnpm test:unit`、`pnpm test:integration` 运行。本轮用例编号用 H 组（host）。

## 4.1 测试策略

| 风险 | 来源 | 怎么测 |
|---|---|---|
| 非本机地址也能读任意文件 | B4 判断漏在某个分支 | 服务端集成测试：`allowExternalOpen` 为假时，`/files/content`（预览、下载）和 `/files/open` 带 `absolutePath` 都返回 403 |
| 跳过鉴权或会话检查 | `absolutePath` 分支绕开 `access()` | 集成测试：无 token、`fileGeneration` 过期时带 `absolutePath` 同样被拒 |
| Windows 路径全被拒，或 UNC 路径被放行 | `parseAbsolutePath` 的规则 | `path-guard` 单测，正反例成对写 |
| 打开了目录，或在中途被替换成链接 | `resolveHostFile` 的边界 | `path-guard` 单测 + 集成测试 |
| `"host"` 漏进文件树、列目录或监听 | 前端多处依赖列目录（02 Stage 2 第 4 条） | 每一处一条用例，并在网络层断言没有带 `"host"` 的列目录或监听请求 |
| 文档链接换算错位 | 新纯函数和 `resolveLink` 的衔接 | 单测：不出根的链接结果与现在完全一致 |
| 原有根内行为回归 | 改了共用的请求链和缓存 | 现有测试保留并通过；只改写 01 §1.7 里断言旧行为的用例 |

## 4.2 Stage 1：服务端（H1–H13）

### `path-guard` 单测

| 编号 | 场景 | 期望 |
|---|---|---|
| H1 | `parseAbsolutePath`：相对路径、空串、含 NUL、含 `.` 或 `..` 段 | `INVALID_FILE_PATH` |
| H2 | `parseAbsolutePath`：`\\server\share\x`、`//server/share/x`、`\\?\C:\x`、`\\.\pipe\x` | `INVALID_FILE_PATH`，且不触发任何文件系统调用 |
| H3 | `parseAbsolutePath`（Windows 下运行，或按平台参数化）：`C:/x/y` 和 `C:\x\y` | 都接受 |
| H4 | `resolveHostFile`：普通文件；macOS 上 `/tmp/a.txt` | 根是所在目录的真实路径（如 `/private/tmp`），`relative` 是文件名，`kind: "host"` |
| H5 | 路径本身是软链接，指向别处的文件 | 跟随到真实文件，根和文件名都取真实路径 |
| H6 | 不存在的路径、无读权限的路径 | 分别映射为 `FILE_NOT_FOUND`、`FILE_ACCESS_DENIED` |

### 路由集成测试（`session-files.integration.test.ts`）

| 编号 | 场景 | 期望 |
|---|---|---|
| H7 | 本机地址，`/files/content?absolutePath=<临时目录外的文本文件>` | 200，内容与 `readPreview` 一致，带 `FILE_GENERATION_HEADER`；返回体里的 `path` 是文件名 |
| H8 | 同上，图片文件；同上，加 `download=1` | 图片字节和正确的 `Content-Type`；下载流的 `Content-Disposition` 是真实文件名 |
| H9 | `absolutePath` 与 `root` 或 `path` 同时出现 | `INVALID_FILE_PATH` |
| H10 | `absolutePath` 指向目录（预览和 `/files/open` 各一次） | `FILE_NOT_FOUND` |
| H11 | 非本机地址（`allowExternalOpen` 为假），预览、下载、`/files/open` 各一次 | 403 `EXTERNAL_OPEN_LOOPBACK_ONLY` |
| H12 | 无 token、`fileGeneration` 过期 | 与根内读取一样被拒 |
| H13 | `/files/open` 带 `absolutePath`：正常文件；`beforeSpawn` 前文件被替换 | 前者交给 `ExternalOpenService` 一次且 `isDirectory: false`；后者拒绝打开 |

列目录、`/files/watch` 带 `absolutePath` 时行为不变，用一条用例固定下来。

## 4.3 Stage 2：前端（H14–H33）

### 纯函数与状态

| 编号 | 位置 | 场景 | 期望 |
|---|---|---|---|
| H14 | `file-paths` | 文档目录 `/a/b` + `c.md`、`../x.md`、`./img/p.png`、带 `#L3` 或 `?v=1` | 拼出正确的绝对路径，查询和锚点截掉 |
| H15 | `file-paths` | `https://`、`mailto:`、`#anchor`、以 `/` 结尾的目录、`\outside.png`、`\\server\share\x.png` | 返回空 |
| H16 | `file-paths` | Windows 文档目录 `C:\proj\docs` + `..\x.md` | `C:\proj\x.md`（分隔符跟随根路径） |
| H17 | `FileViewer` 链接解析 | 根内文档、相对链接不出根 | 仍走 `resolveLink`，结果与现在一致，不经过绝对路径 |
| H18 | `files-tab` | `withOpenedFile({ root: "host", ... })` | `root`、`expandedByRoot`、`selectedFolder` 不变，`preview.root` 为 `"host"` |
| H19 | `files-tab` | `watchTargets` 遇到 `"host"` 预览 | 不产生监听目标 |

### Store、请求链与面板

| 编号 | 场景 | 期望 |
|---|---|---|
| H20 | `loadPreview("host", "/tmp/a.txt")` | 请求带 `absolutePath`，不带 `root`、`path`；缓存键不与根内同名文件冲突 |
| H21 | `"host"` 预览读到 `FILE_NOT_FOUND` | 不向上读父目录；显示“不存在或不是文件”的说明和 “Copy path” |
| H22 | 服务端返回 `EXTERNAL_OPEN_LOOPBACK_ONLY` | 预览状态为 `local-only`，显示原说明页和 “Copy path” |
| H23 | `refreshVisible`；再次打开同一个 `"host"` 文件 | 两种情况都重读一次 |
| H24 | 下载、外部打开 `"host"` 文件 | 经 `session-files.ts` → `client.ts` → `http.ts`，分别带 `absolutePath` 发出 |

### 组件与集成（`FilesView.integration.test.tsx`、`use-files-panel.unit.test.tsx`）

| 编号 | 场景 | 期望 |
|---|---|---|
| H25 | 聊天里点根外绝对路径链接（改写原 L29） | 预览显示文件内容、文件名、完整绝对路径（不是面包屑）；“Download” 可见；文件树不展开、不选中；整个过程没有带 `"host"` 的列目录请求 |
| H26 | 同上，会话未绑项目 | 预览照常显示，不被“只显示 session 根”的过滤隐藏 |
| H27 | 同上，带 `:42` | 滚到第 42 行并高亮；Markdown 文件切到源码视图 |
| H28 | 预览头部的菜单按钮（根内、根外各一次） | 打开的是文件树用的同一个 `FileMenu`；“Open in” 点击后发出外部打开请求；根外文件的复制项没有 “Relative path”；`open-targets` 没有可用应用时不显示 “Open in” 那一组。文件树右键菜单的现有用例不改、照样通过 |
| H29 | scope 读取失败（原 L32，含相对路径和绝对路径各一次） | 显示说明页，不发读文件请求 |
| H30 | 主会话、Sidechat、子代理对话里 `![](/tmp/chart.png)` | 三处都显示图片 |
| H31 | 同上，读取返回 `EXTERNAL_OPEN_LOOPBACK_ONLY` 或 `FILE_NOT_FOUND` | 显示占位，不出现裂图 |
| H32 | 根外 Markdown 文档里的 `![](./img.png)` 和 `[b](./b.md)`；根内文档里的 `[x](../../outside.md)` | 图片显示；点 `b.md`、`outside.md` 按根外文件打开预览 |
| H33 | 改写约第 379–381 行的现有用例 | `..\..\outside.png` 改为按根外读取；`\outside.png` 和 UNC 图片仍不读取 |

## 4.4 浏览器走查

在本机 `ohbaby serve` 下：

1. 让 agent 在 `~/ohbaby-e2e-path-probe/hello.txt` 写文件，并在回复里用**绝对路径**作链接目标（improve-1 A2 不把 `~/` 写法变成链接）。点开能看到内容和完整路径。
2. 让 agent 把一张 PNG 生成到 `/tmp`，在回复里插图，图直接显示。
3. 根外文件预览里点 “Open in” → VS Code、“在 Finder 中显示”，以及 “Download”，都能正常工作。
4. 在外部改动这个文件，切到别的应用再切回浏览器，预览内容更新；再点一次聊天里的链接也会更新。
5. 点一个指向根外目录的 Markdown 链接，不打开文件树，显示“不存在或不是文件”的说明。
6. 网络面板：根外读取只有 `/files/content?absolutePath=…`；没有列目录或监听请求带 `absolutePath` 或 `root=host`。

## 4.5 验收标准

- 01 §1.1 的四个问题都在浏览器里复现不出来。
- H1–H33 全部通过；现有测试除 01 §1.7 列出的旧行为断言外不改，全部通过。
- 非本机地址下，任何带 `absolutePath` 的请求都返回 403（H11）；UNC 和设备路径在服务端被拒（H2）。
- `FileRoot` 类型、列目录接口、监听接口没有改动。
- 02 Stage 3 列出的文档已同步。

## 4.6 对抗性审查要点

- 有没有哪条读文件路径带 `absolutePath` 却没经过 `access()` 或 B4 判断？
- `"host"` 有没有通过类型断言或 `as FileRoot` 混进树、列目录、监听、根切换？02 Stage 2 第 4 条列的五处是否都处理了，还有没有漏掉的？
- `resolveHostFile` 之后到打开之间，文件被换成软链接或目录，会不会读到别的东西？
- Files 文档里的新链接逻辑，有没有让根内文档原本能打开的链接打开到别处？
- 聊天图片对根外路径的读取，失败时是否一律显示占位，不留裂图？
