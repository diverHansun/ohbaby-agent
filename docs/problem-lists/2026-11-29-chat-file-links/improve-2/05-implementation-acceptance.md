# 5. 实施验收

> 对照 [02](02-optimization-plan-and-change-scope.md) 和 [04](04-test-and-acceptance.md) 记录独立审查结果及 macOS 内置浏览器走查。

## 5.1 元信息

| 项 | 值 |
|---|---|
| 议题 / 轮次 | 聊天文件链接 / improve-2（根外文件只读预览） |
| 规划文档版本 | `1ea36c3d`（2026-11-30） |
| 实施范围 | 分支 `codex/dual-workspace-files` 上以 `8608245a` 为基线的 improve-2 改动 |
| 验收日期 | 2026-12-01 |
| 结论 | `tsc -b` 和专项测试通过。macOS 内置浏览器复测了根外文件和图片、外部打开、下载和 Markdown 导航。切回窗口或标签页触发的重读由自动化测试覆盖，Windows 实机待验收 |

工作区里还有 `docs/mcp/*` 的改动和未跟踪的 `docs/mcp/v2/`、`docs/problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/`。它们属于另一个议题，不在本轮范围内，提交时要分开。

## 5.2 实施概况（对照 02）

| 02 条目 | 状态 | 实际实施 | 证据 |
|---|---|---|---|
| Stage 1-1 SDK 协议 | 完成 | `FileOpenRequest` 改成两种形状的联合，另一边用 `never` 互斥 | `packages/ohbaby-sdk/src/contract/files.ts` |
| Stage 1-2 路径换算 | 完成 | `ResolvedRoot.kind` 放宽为 `FileRoot \| "host"`；新增 `parseAbsolutePath`（拒绝 NUL、`.`/`..` 段、`//`/`\\` 开头，Windows 要求盘符）和 `resolveHostFile` | `path-guard.ts`，`path-guard.unit.test.ts`（新增） |
| Stage 1-3 读内容接口 | 完成 | `parseHostPath` 统一做二选一校验和本机地址判断；`fileFor` 在 `access()` 里替代 `rootFor`；下载文件名取真实文件名 | `routes/files.ts` |
| Stage 1-4 外部打开接口 | 完成 | 同样走 `parseHostPath` + `fileFor`；`"host"` 是目录时拒绝，`beforeSpawn` 复查时再查一次是不是文件 | `routes/files.ts` |
| Stage 1-5 列目录、监听、scope 不接受 | 完成 | 这三个接口没改；有一条用例固定 | `session-files.integration.test.ts` |
| Stage 2-1 类型与请求链 | 完成 | `PreviewRoot` 放在 `session-files.ts`；`http.ts` 的 `fileAddress()` 在 `"host"` 时只发 `absolutePath` | `session-files.ts`、`http.ts`、`client.ts` |
| Stage 2-2 FilesStore 与面板 | 完成 | `preview`、`loadPreview`、`readImage` 接受 `PreviewRoot`；缓存键 `host:<路径>`；`watchTargets` 跳过 `"host"`；新增预览错误 `local-only` | `files-store.ts`、`files-tab.ts`、`use-files-panel.ts` |
| Stage 2-3 打开 | 完成 | scope 读取失败才走 `openOutside`；`outside` 结果改为 `root: "host"`；再次打开同一个根外文件时静默重读 | `use-files-panel.ts` 的 `openTarget`、`openFile` |
| Stage 2-4 绕开列目录（五处） | 完成 | 未绑项目的过滤放行 `"host"`；`"host"` 直接 `loadPreview`；`previewEntry`、`listedWindowsPath` 不查列表；`previewFailed` 不向上读父目录 | `FilesView.tsx`、`files-store.ts` |
| Stage 2-5 标签与视图 | 完成，有小调整 | `withOpenedFile` 对 `"host"` 不动树；头部只显示文件名，完整路径放在头部下方一行（可选中、不截断）；“不存在或不是文件”说明带 “Copy path”；`local-only` 显示原说明页 | `files-tab.ts`、`FileViewer.tsx`、`FilesView.tsx`、`files.css` |
| Stage 2-6 预览头部菜单按钮 | 完成 | `FileMenu` 输入收窄为 `name`、`absolutePath`、可选 `relativePath`；预览头部的 “File actions” 按钮复用 `FilesView` 里同一个 `menu` 状态 | `FileMenu.tsx`、`FileViewer.tsx`、`FilesView.tsx` |
| Stage 2-7 聊天图片 | 完成 | `loadImage` 对 `outside` 按 `"host"` 读 | `use-files-panel.ts` |
| Stage 2-8 文档里的链接和图片 | 完成 | 新纯函数 `resolveAbsoluteLink`；`resolveDocumentLink` 先走 `resolveLink`，跑出根或文档本身在根外时再拼绝对路径 | `file-paths.ts`、`FileViewer.tsx` |
| Stage 3 文档同步 | 完成 | 服务端 `dfd-interface.md`、`data-model.md`，前端 `04`、`06`、`08` 都已更新 | `docs/ohbaby-server/dual-workspace-files/`、`docs/ohbaby-web/2026-11-27-dual-workspace-files/` |

## 5.3 规划与实际的差异

| 维度 | 规划（02） | 实际 | 原因 | 影响 |
|---|---|---|---|---|
| 数据结构 | `FileRequest.root` 放宽为 `PreviewRoot` | 同时新增 `DirectoryRequest`（`root` 限定为 `FileRoot`），`list` 只收它 | 让“`"host"` 不进列目录”在类型上就挡住 | 比规划更严，好事 |
| 协议文档 | 02 §2.4 没列 `openapi.ts` | `openapi.ts` 补了 `absolutePath` 参数、403 说明和 `/files/open` 的 `if/then/else` 请求体 | 协议对外说明要一致 | 越界但合理 |
| 视图 | 头部显示完整绝对路径 | 头部显示文件名，完整路径单独一行放在头部下方 | 头部空间窄，路径放下面不用截断 | 效果符合 00 C2 第 1 条 |
| 错误处理 | 根外“不存在”说明提供 “Copy path” | 有 “Copy path”，但去掉了根内说明页的 “Close” 按钮 | 未说明 | 用户只能靠打开别的文件离开这个说明页，见 §5.5.2 |
| 错误处理 | scope 读取失败时显示说明页（H29） | `FilesView` 在 scope 出错或未就绪、但有 `outside` 时，不再显示整页错误，而是显示说明页 | 原来 scope 出错会盖住说明页 | 为 H29 服务，属于必要的配套改动 |
| 测试位置 | 04 写 H14–H16 放在 `file-paths` | 放在 `files-tab.unit.test.ts` 里 | 未说明 | 只是位置不同 |
| 数据流、依赖 | — | 与规划一致，没有新增依赖 | — | — |

## 5.4 实施理由与注意事项

- **FileViewer 读图不再等 scope**。原来 `loadImage` 会 `waitForScope`，现在直接用 `store.scope`。这依赖一个隐含前提：`FilesView` 只在 scope 为 `ready` 时才渲染 `FileViewer`。以后谁要是让 `FileViewer` 在 scope 加载中也能显示，读图会把根内图片误判成根外。建议在 `loadImage` 旁边补一句注释，或者加一个 `status !== "ready"` 的提前返回。
- **文档链接要先编码再解析**。`resolveDocumentLink` 把拼好的绝对路径 `encodeURIComponent` 后交给 `resolveFileRefTarget`，因为后者会再解码一次。改这两处任何一处都要一起看。
- **`openFile` 的重读条件**。判断“同一个根外文件再次点击时要不要重读”的条件有四层（是不是 `"host"`、是不是同一个文件、面板是不是开着、有没有缓存）。行为对，测试也有，但读起来费劲，后续可以抽成一个具名函数。
- **B4 挡不住隧道和反向代理**。02 §2.6 已记录为已知限制，本轮没有变化。

## 5.5 实施成果（对照 04）

### 5.5.1 验收项结果

运行命令：

```bash
pnpm typecheck
```

```bash
npx vitest run packages/ohbaby-server/src/files packages/ohbaby-server/src/app/session-files.integration.test.ts apps/ohbaby-web/src/ui/side-panel/files apps/ohbaby-web/src/api/daemon apps/ohbaby-web/src/ui/conversation/chat-file-links.integration.test.tsx
```

结果：`tsc -b` 退出码 0；29 个测试文件、384 条用例全部通过。

| 编号 | 结果 | 证据 |
|---|---|---|
| H1–H3 | 通过 | `path-guard.unit.test.ts` 的 `parseAbsolutePath` 三组用例；Windows 用平台参数模拟 |
| H4–H6 | 通过 | `resolveHostFile` 四条用例，含 macOS `/tmp` 别名、软链接、不存在、无权限 |
| H7–H8 | 通过 | `session-files.integration.test.ts` 的 “absolute file addresses” 组 |
| H9–H12 | 通过 | 同上：二选一、目录、UNC/设备路径、非本机地址（预览、下载、打开）、无 token 和过期 generation |
| H13 | 部分 | 正常打开和“`beforeSpawn` 前被换成目录”都测了；“换成软链接”没有单独用例，靠 `followLinks: false` 加现有 `O_NOFOLLOW` 逻辑兜住 |
| 列目录、监听不变 | 通过 | “keeps directory listing and watch on workspace/session roots” |
| H14–H16 | 通过 | `files-tab.unit.test.ts` 里的 `resolveAbsoluteLink` 用例 |
| H17 | 间接覆盖 | 没有专门断言“根内不出根的链接不经过绝对路径”；现有根内链接用例不改照样通过，`resolveAbsoluteLink` 的 `relativeDir` 守卫没有单测 |
| H18–H19 | 通过 | “keeps the tree unchanged when opening a host file”，同一用例断言 `watchTargets` |
| H20–H22 | 通过 | `files-store.unit.test.ts` 的缓存与刷新用例、错误映射用例 |
| H23 | 通过 | `use-files-panel.unit.test.tsx` “quietly re-reads a host preview…” |
| H24 | 通过 | `session-files.unit.test.ts` “sends only absolutePath…” |
| H25–H27 | 通过 | `chat-file-links.integration.test.tsx` 主会话根外链接；`FilesView.integration.test.tsx` 未绑项目、`:42` 行跳转、文件树不选中、只列一次根目录 |
| H28 | 通过 | `FilesView` 菜单用例（根内、根外各一次，检查 “Relative path”）；无可用应用时只剩 Copy |
| H29 | 通过 | 相对路径和绝对路径各一次，scope 出错时显示说明页和 “Copy path” |
| H30–H31 | 通过 | 主会话、Sidechat、子代理三处显示根外图片；403、404 时保留占位 |
| H32 | 通过 | “navigates from a workspace Markdown document to a host document…” |
| H33 | 通过 | `..%5C..%5Coutside.png` 改为按 `"host"` 读；`%5Coutside.png` 和 UNC 图片仍不读 |
| §4.4 浏览器走查 | macOS 主要场景通过 | 使用编译后的 `ohbaby serve`、隔离会话和内置浏览器。逐项结果见下表 |

| §4.4 场景 | 实测结果 |
|---|---|
| 1. 根外文本 | agent 在临时目录写入文本。点击聊天链接后，预览显示文件名、完整路径和内容 |
| 2. 根外 PNG | agent 写入的 PNG 在聊天里直接显示。根外 Markdown 中的相对图片和同目录链接也能打开 |
| 3. 外部打开和下载 | VS Code 打开了测试文本，Finder 选中了同一个文件。下载内容与磁盘原文件逐字节一致 |
| 4. 重读 | 在浏览器外修改文件后，再点链接能读到新内容。收起侧栏后再点链接，实际只发出一次读请求。内置浏览器切换时未观察到对应的焦点事件，`focus` 和 `visibilitychange` 两个入口均由 H23 的自动化测试验证 |
| 5. 根外目录 | 显示“文件不存在或不是文件”和 “Copy path”，文件树保留当前工作区 |
| 6. 请求参数 | 根外读取发出 `GET /files/content?absolutePath=…`，目录列表和监听请求仍使用 `workspace` 根 |

附加走查验证了根内 Markdown 的链接跨出工作区，以及根外 Markdown 跳到第 42 行、切换到源码并高亮该行。全仓测试通过 6,182 项单元测试、2,725 项集成测试、606 项契约测试。集成测试跳过 13 项，真实服务烟测按默认配置跳过 12 项。

回归：被改写的旧用例只有两条，“L29 renders OutsideViewer…” 和 “I14-I18 & I22 … blocks escapes”，都在 01 §1.7 预期之内。其余现有用例没有改，全部通过。

### 5.5.2 SWE 层面评估

整体评价：改动集中，复用做得好，没有引入新概念。服务端只加了“绝对路径 → 临时根 + 文件名”这一层换算，后面全部走现有的读取、下载、打开和复查逻辑。前端把 `"host"` 限制在单文件操作里，列目录在类型上就挡住了。`FileMenu` 收窄输入后，树和预览共用一个菜单，符合用户“前端 kiss、复用组件”的要求。

| 发现 | 严重性 | SWE 依据 | 建议 |
|---|---|---|---|
| 根外“不存在”说明页没有 “Close” | 低 | 一致性：根内同类页面有关闭入口，根外没有 | 加回 “Close”，或者确认这是有意的并写进前端 04 |
| `FileViewer.loadImage` 依赖“scope 已就绪才渲染”这一隐含前提 | 低 | 隐式耦合：前提写在另一个组件里 | 加 `status !== "ready"` 的提前返回或注释 |
| `openFile` 重读条件嵌套四层 | 低 | 可读性 | 抽成具名函数，比如 `shouldRefreshHost` |
| H13 软链接替换、H17 `relativeDir` 守卫没有直接用例 | 低 | 测试应覆盖高风险分支 | 各补一条用例 |
| 安全边界 | 无问题 | 框架 4：校验在服务端完成；B4 判断、`access()` 鉴权、UNC 拒绝都在读盘之前 | — |

存量问题（不展开）：B4 只看 daemon 绑定的地址，挡不住隧道，02 §2.6 已记录。

## 5.6 重要文件修改清单

| 文件 | 修改摘要 | 类型 |
|---|---|---|
| [contract/files.ts](../../../../packages/ohbaby-sdk/src/contract/files.ts) | `FileOpenRequest` 联合类型 | 修改 |
| [path-guard.ts](../../../../packages/ohbaby-server/src/files/path-guard.ts) | `parseAbsolutePath`、`resolveHostFile` | 修改 |
| [path-guard.unit.test.ts](../../../../packages/ohbaby-server/src/files/path-guard.unit.test.ts) | H1–H6 | 新增 |
| [routes/files.ts](../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts) | `/files/content`、`/files/open` 接受 `absolutePath` | 修改 |
| [openapi.ts](../../../../packages/ohbaby-server/src/app/openapi.ts) | 协议说明 | 修改 |
| [session-files.integration.test.ts](../../../../packages/ohbaby-server/src/app/session-files.integration.test.ts) | H7–H13 | 修改 |
| [session-files.ts](../../../../apps/ohbaby-web/src/api/daemon/session-files.ts)、[http.ts](../../../../apps/ohbaby-web/src/api/daemon/http.ts)、[client.ts](../../../../apps/ohbaby-web/src/api/daemon/client.ts) | `PreviewRoot`、`DirectoryRequest`、`fileAddress()` | 修改 |
| [file-paths.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts) | `resolveAbsoluteLink` | 修改 |
| [files-store.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts)、[files-tab.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-tab.ts) | `"host"` 缓存、`local-only`、不动树、不监听 | 修改 |
| [use-files-panel.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts) | 打开、重读、聊天图片 | 修改 |
| [FilesView.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FilesView.tsx)、[FileViewer.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx)、[FileMenu.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileMenu.tsx) | 绕开列目录、完整路径、预览头部菜单、文档链接 | 修改 |
| [mock-files.ts](../../../../apps/ohbaby-web/src/dev/mock-files.ts) | mock 适配 `PreviewRoot` | 修改 |
| 服务端和前端设计文档 5 份 | Stage 3 同步 | 修改 |

## 5.7 待办

1. 在 Windows 实机验证盘符路径、预览、下载和外部打开。
2. §5.5.2 保留独立审查的低严重性发现。
