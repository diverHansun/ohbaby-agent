# 第二轮测试与验收

[决策记录](00-discussion.md) · [实施方案](02-optimization-plan-and-change-scope.md)。2026-12-28 的数据来自旧版和隔离实验。四个阶段的实际结果和公开发行前待测项见[实施与验证记录](05-implementation-and-acceptance.md)。

## 分阶段验收

| 阶段 | 合并前要验证什么 |
| --- | --- |
| Stage 1 | 从打包目录独立启动，记录文件数和冷启动时间。验证归档外资源、执行器、原生模块、Web、终端、搜索、SSH。Linux 保留独立 Node。完整签名与安装耗时在 Stage 4 再核对 |
| Stage 2 | 运行下表 Q1、Q2 用例。查版本不加载 Agent。对四个平台核对附件与摘要，完整安装和仅准备共用制品。仅准备期间原 CLI 和服务仍可用 |
| Stage 3 | 运行 Q3、Q4 用例。用临时记录先测首启和中断，再测旧 App 交接、用户选择及迟到回调。停服后无 CLI 联网、解压和安装脚本 |
| Stage 4 | 按文末方法做连续升级，区分首跳和日常耗时。阶段分支合入开发分支后再操作真实窗口，检查更新、取消、重试和恢复。合回 main 后复跑端到端测试 |

每阶段记录实际机器、构建来源、测试结果及未覆盖项。模拟交接、临时包和真实系统安装分别记录，不能互相替代。

## 真机记录

用 0.1.27 的后端目录模拟 CI 产物。只打包 `node_modules`，跳过 `*.d.ts` 和 `*.map`。在空目录解压，使用官方脚本配套的 Node 24.22.3。计时从本地已有压缩包开始，不含下载和制作压缩包。各机的来源、磁盘和缓存不同，不能据此给操作系统排快慢。

| 环境与来源 | 压缩包 / 解压文件数 | SHA-256 | 解压 | CLI 版本检查 |
| --- | --- | --- | --- | --- |
| macOS ARM64，本地 stage | tar.gz 53.3 MiB / 16,652 | 约 0.12 秒 | 1.44、1.49、1.57 秒 | 约 0.22 秒 |
| Windows 11 x64，已安装 App 的 runtime | ZIP 63.9 MiB / 16,659 | 0.67、0.20 秒 | 11.73、49.28 秒 | 33.01、1.22 秒 |
| 树莓派，Ubuntu 24.04.5 ARM64，官方 deb | tar.gz 62.9 MiB / 16,667 | 0.056、0.059 秒 | 4.90、9.05 秒 | 8.45、1.02 秒 |

- Mac 已验证原生模块、rg、前台服务、Web 和停服，另做过临时 ASAR 实验，见[平台验证](00-discussion.md#平台验证)。
- Windows 先用系统 tar.exe 解到普通路径，再用 .NET ZipFile 解到含中文和空格的路径。两轮均返回 0.1.27，sharp、node-pty、koffi、keyring 加载成功，rg 能执行，临时指针能替换。路径、解压工具和缓存同时变化，各测一次，不能把差异归因于中文路径。查版本第一次超过现有 Windows 30 秒探测上限。
- 树莓派保留原有 0.1.20。GitHub 直连超时后由 Mac 中转 [0.1.27 ARM64 deb](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-linux-arm64.deb)，两端与发行附件摘要核对一致。仅用 `dpkg-deb -x` 提取。表中两次分别用普通路径和含中文空格路径，都能加载 sharp、node-pty、koffi、keyring，执行 rg，并替换临时指针。
- 树莓派另一次解压为 12.35 秒，连续查版本为 1.08、0.94、0.94 秒。临时前台服务首页返回 200，包含 Web 启动信息。首次 8.45 秒的原因还不能确定。现有 [CLI 探测](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/cli-sync.cjs#L52)在非 Windows 上限为 3.5 秒，不能据此判定候选损坏或 CLI 不存在。
- 树莓派再次独立解压用时 10.06 秒，查版本 2.96 秒。两轮从启动前台命令到 Web 可访问分别为 13.07 秒和 10.86 秒。给临时前台命令发送 SIGINT 后，两次退出码都为 0，服务记录仍是 `running`。第二次继续轮询，约 0.5 秒后原 PID 消失，状态为 `stopped`，清理为 `confirmed`，两份记录的 PID 和进程标识都与启动时一致。这个间隔不固定，升级不能只等命令退出或写死延时。

这些实验没有替换正式安装、重启在用服务或操作用户数据库。临时指针测试只验证同目录文件替换。它无法证明断电恢复、锁竞争或新版切换流程已经通过。树莓派不能覆盖 Linux x64、图形环境、系统授权和 deb 原位升级。

### 为什么查版本也会慢

Mac 和 Windows 分别用 Node 模块加载钩子跟踪 0.1.27 的 CLI，单次 `--version` 在两台机器上各加载 946 个不同文件，包含 OpenAI、Anthropic、Zod 等依赖。[命令入口](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/bin.ts#L786)在解析参数前就[加载了 Agent](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/bin.ts#L447)。这说明查版本做了额外工作，无法单凭文件数解释 Windows 首次耗时。

Windows 再用已安装 App 的后端交替测三轮。相同 Node 只读包版本用时 0.25、0.13、0.07 秒，完整 `--version` 用时 2.52、2.21、2.68 秒。只读元数据是对照组，不能证明命令可运行，也不能当作优化后的成绩。

实施后单独运行 `--version` 和安装信息查询，检查输出、退出码以及加载的模块。两者都不应载入 Agent、模型 SDK 或项目配置。版本检查仍须实际执行候选命令。验证完整运行能力另外跑服务和 Web 测试。

## 自动化检查

在仓库根目录运行。实施前在 Mac 上验证旧版基线，合计通过 278 项，跳过 2 项。桌面测试通过 103 项，跳过 1 项 Windows 专用测试。发布检查通过 5 项，下列六个 Vitest 文件通过 135 项。安装脚本集成测试通过 35 项，跳过 1 项 Windows 用例。旧版基线没有跑最后一条桌面端到端命令。实施后的结果见[实施与验证记录](05-implementation-and-acceptance.md)。

```sh
pnpm desktop:test
node --test scripts/check-desktop-release.test.mjs scripts/pack-cli-release.test.mjs scripts/release-patch.test.mjs
pnpm exec vitest run \
  packages/ohbaby-cli/src/install/install-method.unit.test.ts \
  packages/ohbaby-cli/src/install/script-uninstall.unit.test.ts \
  packages/ohbaby-cli/src/cli/commands/update.unit.test.ts \
  packages/ohbaby-cli/src/cli/foreground.integration.test.ts \
  packages/ohbaby-server/src/runtime/daemon/startup-records.unit.test.ts \
  apps/ohbaby-web/src/ui/update/desktop-update.unit.test.ts
pnpm exec vitest run tests/integration/cli/install-*.integration.test.ts
pnpm desktop:e2e
```

| 用例 | 必须观察到的结果 |
| --- | --- |
| Q1 · PATH 第一份是 npm、损坏入口、旧脚本或未知来源，第二份是官方版 | 不越过第一份安装，不写任何一份 CLI。探测不能打开 TUI 或触发更新 |
| Q1 · 没装 CLI、同版、更高版、数据目录不同、用户选仅更 App | 不取 CLI 包，不改 PATH 和指针。终端单独更新也不修补 App |
| Q2 · 四平台产物和两份脚本，故意缺件、重复、改摘要或填错架构 | 发布检查拒绝错误清单。客户端拒绝错误附件、老脚本和无准备能力的脚本，不执行完整安装或回退 npm |
| Q2 · 私有 Node 可复用、缺失、版本变化，候选已好或损坏 | 用正确 Node 实跑目标版本。中文和空格路径可用，损坏的非活动候选能重试，准备阶段旧命令和旧服务仍可用 |
| Q2 · 同时准备、手动更新、卸载、断电留锁、磁盘不足 | 独立临时目录，不覆盖用户操作。仅安装脚本按原规则回收已确认过期的锁。下一次准备可清过期文件，不删在用版本 |
| Q3 · CLI 先好、后好、失败、重试、关窗重开、桌面下载失败 | 只有符合 Q3 的正常路径自动继续一次。等待和重试期间停服次数为零，桌面已下载时只重试 CLI |
| Q3 · 仅更 App 后旧任务完成，或停服确认期间旧回调到达 | 范围不变、确认不丢失、不补装。恢复窗口不等慢探测，不出现 CLI 操作。无额外弹窗 |
| Q4 · 活动任务、连接变化、退出未完成、清理异常、身份未知 | 不误停、不强杀。旧确认失效。只有允许继续的清理异常经复查确认后可仅更 App |
| Q4 · 记录写失败、安装器取消、旧 App 重开、未立即重启、旧格式或损坏记录 | 写失败不交接。只有目标 App 首次成功消费有效记录才可切换。延迟打开时，先查用户是否已改装 |
| Q4 · 已消费后崩溃、锁忙、原指针或候选变化、启动器被换、写入前后中断 | 最多一次切换，实际指针为完整旧值或新值。重启和服务重试都不补切。失败按实际状态在关于页提示，修复后消失 |
| Q4 · 旧服务抢跑、同版服务已在、新版服务或数据库更高、服务启动失败 | 旧服务给重试或退出。同版验证身份和 Web 后复用。更高版本走 App 恢复。全程最多一个服务，不回滚数据库 |
| 打包 · 从安装位置启动，脱离源码目录和开发依赖 | 各端验证签名或包校验、执行器清单、图片、rg、PTY、SSH、Web、TUI、共享服务启停，以及单独卸载任一入口后另一端可用 |

## 真实升级与放行

1. macOS ARM64、Windows x64、Linux x64 和 ARM64 各用同机、同盘、同样的安装位置跑两跳。第一跳从 0.1.27 到首个优化版，第二跳从优化版到下一版。分开记录只装 App、官方脚本联动和 npm 共存。首跳可能仍出现旧版停服等待和散文件卸载，不能与日常结果混算。
2. 记录点击更新、桌面包就绪、CLI 就绪、确认重启、旧服务退出、系统安装器开始和结束、目标 App 首启、指针结果、Web 校验及主窗口可操作时间。单列用户停留、系统授权、失败重试。并行耗时不能相加。
3. 报三段耗时。桌面包就绪到主窗口可用，确认重启到主窗口可用，旧服务退出到新版 Web 验证成功。另报 CLI 从准备到可用的总时间，与同机旧安装方式比较。Windows 拆出卸载、解压和复制，Linux 拆出授权和 deb 安装，macOS 拆出签名校验和替换。
4. 日常路径每种场景至少重复三次，保留原始值和中位数。自动继续时用进入停服检查的时刻代替二次点击。停服后 CLI 只允许做本地复核和指针切换。日志中不能出现停服后为 CLI 发起的下载、npm、解压、外部安装脚本或批量清理。
5. 逐平台比较日常升级和普通冷启动。日常停机中位数应短于同机旧流程，普通启动不新增等待 CLI 的步骤。若下载后总耗时变长、冷启动持续变慢或任一平台无改善，先查分段数据，不能只凭文件数减少宣布通过。45 秒是观察目标，尚未约定为跨平台承诺。

一旦发生误更新、重复切换、未确认停服、数据库回滚或无法恢复工作，就暂停发布。发布前另按[发布和过渡](02-optimization-plan-and-change-scope.md#5-发布和过渡)检查精确版本、旧脚本链接、公开附件与 npm 标签顺序。验收报告须列出未测平台和失败项。
