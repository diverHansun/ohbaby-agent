# Web 端 SSH 设备菜单和远程目录连接失败

## 复现环境

2026 年 12 月 23 日，Mac 上从源码工作区启动 `pnpm --filter ohbaby-cli start serve`，版本为 0.1.25。在 Web 端新建对话，点击 **Local**，选择 `hansun-pi`。也可以从 **Add SSH connection…** 添加主机。进入选择目录的弹窗后，页面显示 `Logged in, but this device couldn't be set up for ohbaby (deploy: MISSING_PACKAGE).`。

## 1. 设备多时，添加连接的按钮被挤出视野

[设备菜单](../../../apps/ohbaby-web/src/ui/ssh/DevicePicker.tsx)每次打开都会请求连接列表。[后端](../../../packages/ohbaby-agent/src/host/ssh-connections.ts)合并本机 SSH 配置中的明确别名和手动保存的连接，按连接参数去重。两个别名即使指向同一台机器也会分开显示。添加连接时先保存再浏览目录，所以出现在菜单里并不代表连接成功。

本机有 6 个 SSH 别名。用真实组件和编译后的样式在浏览器里增加模拟条目，得到以下结果。

| SSH 条数 | 桌面菜单高度 | 打开时能看到添加入口 |
| --- | --- | --- |
| 6 | 284 px | 能 |
| 8 | 346 px | 能 |
| 12 | 420 px | 不能 |
| 60 | 420 px | 不能 |

桌面菜单已有 420 px 的上限，但 Local、设备和添加入口一起滚动。小窗口里，整个菜单翻到按钮上方仍可能盖住按钮。手机使用单独的底部面板。

修复时沿用[模型菜单](../../../apps/ohbaby-web/src/ui/composer/ModelMenu.tsx)的做法。桌面只滚动设备列表，保留 Local 和添加入口，通常展示 6～8 行，窗口较矮时按可用空间缩短。超过 8 条时提供筛选，保留键盘操作和手机布局。

## 2. 本机缺少远程执行器

SSH 能登录，`uname -sm` 返回 `Linux aarch64`。但选择远程目录还需要 ohbaby-exec。它是随宿主发行的程序，由宿主选择对应平台的文件，按需上传到远端并启动。树莓派上无需另装 Node.js 或 npm 包。

本次 Web 服务使用工作区的 `ohbaby-exec`。该包的 package.json 存在，整个 `packages/ohbaby-exec/bin/` 目录缺失。[读取发行清单](../../../packages/ohbaby-agent/src/execution/ssh/release.ts)时找不到 `bin/manifest.json`，连接在识别目标平台和上传前就中止了。普通 `pnpm build` 不构建发行包，在 Mac 上仅构建本机程序也无法得到 Linux ARM64 文件。

同版本 npm 正式包包含清单及四个平台的程序，下载后校验通过。为源码工作区提供显式命令 `pnpm exec:prepare`，按执行器版本获取完整包，复用[发行验证逻辑](../../../packages/ohbaby-exec/scripts/release.mjs)，验证成功后再安装到工作区。普通构建和连接过程不隐式下载程序。已有本地构建需要保留，避免覆盖开发者的文件。

## 3. 报错声称已登录，却没说清缺什么

[选择目录](../../../packages/ohbaby-agent/src/host/ssh-workspaces.ts)与测试登录走不同路径。无密码的首次浏览请求会先调用 [acquire](../../../packages/ohbaby-agent/src/execution/ssh/connections.ts) 读取本地执行器版本。禁用子进程后，仍可用编译后的后端复现相同错误。这条路径在启动 SSH 前就能失败。

原来清单无法读取、清单没有目标平台、对应文件缺失都报 MISSING_PACKAGE。服务端为保护本机信息只传阶段、错误码和通用信息。[Web 提示](../../../apps/ohbaby-web/src/ui/ssh/ssh-text.ts)又把部署阶段的错误统一写成已登录，用户无法判断该检查哪台机器。

保留服务端脱敏，分别返回 EXEC_MANIFEST_INVALID、EXEC_TARGET_MISSING、EXEC_BINARY_MISSING。Web 说明宿主缺少什么、如何准备或重新安装，并兼容旧服务的 MISSING_PACKAGE。不得暴露本机路径、SSH 输出或凭据。可用旧版本的回退逻辑保持不变。

## 验收标准

- 6、8、12、60 条设备分别检查菜单高度、入口可见性、筛选、键盘导航和小窗口定位。
- 分别验证三种缺包原因、旧服务错误码和敏感信息过滤。验证准备命令可重复运行，坏包和版本不匹配时保护原有文件。
- 用编译后的 Web 端和真实 SSH 连接 `hansun-pi`，浏览并确认一个已有目录，检查新对话显示远端设备和所选路径。只验收到目录选择，不发送模型请求。

## 修复与实测结果

### 菜单

桌面端和手机端都将设备放入独立滚动区域。超过 8 条显示筛选框，筛选只作用于 SSH 设备。打开菜单时会把选中的设备滚到可见区域。手机沿用底部面板，并保留取消按钮。屏幕特别矮时，固定区域放不下的内容仍可滚动。

用 Chrome 打开编译后的 Web 页面，读取本机的 6 个别名，在隔离的配置目录中补充测试条目。下表为实际测量结果，单位为 CSS 像素。

| 窗口 | 设备数 | 菜单高度 | 设备列表可见高度 |
| --- | ---: | ---: | ---: |
| 1276 × 813 | 6 | 284 | 185 |
| 1276 × 813 | 8 | 346 | 247 |
| 1276 × 813 | 12 | 384 | 247 |
| 1276 × 813 | 60 | 384 | 247 |
| 1280 × 520 | 60 | 319 | 182 |
| 390 × 844 | 60 | 634 | 391 |
| 568 × 320 | 60 | 256 | 48 |

桌面端各组的 Local 和添加入口都可见，菜单没有遮住设备按钮。筛选、方向键、End 和 Escape 均通过。手机竖屏可直接看到 Local、添加入口和 Cancel，短横屏也能打开添加连接弹窗。

### 发行包和错误提示

执行 `pnpm exec:prepare` 获取了 ohbaby-exec 0.1.25，第二次执行直接复用已校验的文件。命令只更新被 Git 忽略的 `bin/`，替换前将旧目录备份到包内的 `dist/`。离线使用和备份说明见[执行器 README](../../../packages/ohbaby-exec/README.md)。

| 报错 | Web 提示指向的问题 |
| --- | --- |
| `EXEC_MANIFEST_INVALID` | 运行 ohbaby 的电脑缺少清单，或清单无效 |
| `EXEC_TARGET_MISSING` | 清单中没有目标设备对应的平台 |
| `EXEC_BINARY_MISSING` | 清单中包含对应平台，但找不到程序文件 |
| `MISSING_PACKAGE` | 旧服务只知道本机执行器包缺失或不完整 |

后端测试覆盖实际缺包、HTTP 错误脱敏和旧程序回退。浏览器测试分别模拟四种 HTTP 错误，确认提示包含 ohbaby-exec 和修复命令，不再声称已登录。

### 真实 SSH 连接

使用隔离的本地 Web 服务、临时数据库和 Chrome 浏览器，保留本机 OpenSSH 配置。测试前树莓派上没有执行器安装记录。两条路径都使用真实设备和真实 HTTP 接口，没有拦截请求。

1. 从 **Add SSH connection…** 填写 `hansun-pi`，测试登录成功，再点击 **Add**。
2. 在新的服务进程和浏览器上下文中，直接从 **Local** 菜单选择 `hansun-pi`。

两次均成功打开远端主目录，进入 `Documents` 并点击 **Choose this folder**。`browse`、`listDirectory`、`confirm` 均返回 HTTP 200，确认响应包含选择凭据。弹窗关闭后，输入框显示 `hansun-pi` 和 `Documents`，目录按钮的完整路径与服务端确认结果一致。远端执行器为 Linux ARM64 0.1.25，文件 SHA-256 与本机清单一致。保留远端执行器供下次连接复用，没有发出聊天消息。

### 回归检查与审核

本次定向 Vitest 测试通过 161 项，另有 3 项可选实机测试跳过（独立安装、跨会话工具执行和 Windows 远端）。SSH 工作区 HTTP 端到端测试通过 1 项，发行包测试通过 5 项。CLI 和 Web 构建、类型检查及改动代码的格式检查通过。ESLint 没有错误，保留两处原有的返回类型警告。

Gemini 4 Carbon 参与前后端审核，提出菜单下方空间较大时，浏览器对小数像素取整可能导致菜单错误上翻。用 Chrome 在 1120 × 520 窗口、21 条设备的情况下测试 8 组小数坐标，均未遮住按钮。保留原有共享菜单的翻转规则。该项尚未在其他浏览器引擎验证。
