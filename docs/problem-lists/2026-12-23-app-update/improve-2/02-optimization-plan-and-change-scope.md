# 第二轮实施方案

[Q1～Q4 已确认](00-discussion.md) · [测试与验收](04-test-and-acceptance.md) · 基线 `1e7eec88`。实施顺序已确认，按下表逐阶段验收。

目标是缩短从点击重启到能继续工作的时间。桌面包减少散文件，CLI 把下载和解压移到停服前。后台准备也要计时，以免把等待藏进下载进度。

## 开发顺序

四个阶段在本地开发分支上依次集成。每个阶段从开发分支另开临时分支，按功能分批提交，通过该阶段验收再合并。下文第 1～5 节按模块和流程说明，实际施工顺序如下。

| 阶段 | 依次完成 | 边界 |
| --- | --- | --- |
| Stage 1 · App 安装 | 后端归档与 Linux 裁剪、真实资源路径、打包与启动验证 | 先单独验证安装和启动，不改更新协调 |
| Stage 2 · CLI 分发 | 轻量查询与安装识别、CI 独立包、官方脚本完整安装与仅准备 | 可独立安装和升级，尚不接管 App 流程 |
| Stage 3 · 版本联动 | 先做新 App 的首启切换与恢复，再接旧 App 下载和交接，最后接更新窗口和关于页 | 一次尝试，复用现有锁、记录与窗口 |
| Stage 4 · 真实升级 | 测试包连续升两次，按平台核对速度、交互与故障恢复 | 在开发分支做整体验收，确认后合回 main，再跑端到端回归 |

各阶段都做独立代码审查和反例验证。验收与公开发布分开进行。测试使用隔离目录和内部包，不替换用户的日常安装。见[分阶段验收](04-test-and-acceptance.md#分阶段验收)。

## 整体自检与交叉审查

先按旧 App、目标 App 和用户单独执行 CLI 三条路径走查。随后用 calling-pi 请 Gemini 4 Neon 和 Opus 5.6 分别以 high 审查，再交换意见。Q1～Q4 可以同时成立，没有发现需要改变用户选择的冲突。以下是对实施细节的修正。

| 真实场景 | 现有行为或缺口 | 处理 |
| --- | --- | --- |
| App 开着，想先准备 CLI | [现有脚本](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/install.sh#L820)会先检查服务，旧脚本也可能忽略新参数继续安装 | 只运行明确支持“仅准备”的目标脚本。该分支不能进入激活流程 |
| 启动恢复、旧记录超时 | [检查更新](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/update.cjs#L157)仍探测 CLI，[停服前](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/main.cjs#L228)还会等上次结果 | 恢复直接跳过 CLI。旧记录只核对安装结果，不能授权写入，也不触发 CLI 弹窗 |
| 用户刚点了仅更 App，CLI 才完成 | 现在只有桌面包的 `ready` 状态，容易误报“可重启”或覆盖停服确认 | 下载结束只决定一次是否自动继续。主进程固定本次范围，丢弃过期结果 |
| 新 App 和旧 CLI 同时启动 | [版本不符](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/runtime.cjs#L129)目前不会进入[重试分支](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/startup.cjs#L43) | 确认服务较旧时加入原有重试提示。服务较新或数据库较新仍走 App 恢复 |
| 每次都从 App 更新 | 完整脚本才清旧版本，长期会积累大量目录。两个准备任务还可能共用固定的 `.partial` | 用独立临时目录，复用安装锁发布。下次准备时清理过期候选与版本，首启不做清理 |

两位审查者最终都建议复用安装脚本。App 不再实现一套 Node 下载、代理、校验和解压逻辑。我们保留 Q4 的停服记录指纹，防止安装期间旧服务重开又退出后沿用旧确认。指纹由[现有检查](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-server/src/runtime/daemon/startup-records.ts#L660)返回，跨版本不一致就跳过 CLI。用前后两版读取同一组样本验证兼容性，不另存服务记录、令牌或第二套摘要。

## 1. 一次构建，分别产出桌面包和 CLI 包

改 [stage.mjs](../../../../apps/ohbaby-desktop/scripts/stage.mjs)、[打包配置](../../../../apps/ohbaby-desktop/electron-builder.config.cjs)、[CI](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/.github/workflows/desktop.yml#L70) 和[发布检查](../../../../scripts/check-desktop-release.mjs)。先做好产物，再接更新入口。

- 从同一份生产依赖生成两类产物。CLI 包根目录是 `node_modules/`，保留 Web、执行器、原生模块和可执行权限。先只尝试排除 `*.d.ts`、`*.map`，用裁剪后的包跑测试。桌面包不带第二份 CLI 压缩包。
- CLI 附件名用 `ohbaby-cli-<版本>-<平台>.<格式>`。平台为 `darwin-arm64`、`linux-x64`、`linux-arm64`（tar.gz）和 `win32-x64`（ZIP）。在汇总发布附件时，从同一提交额外上传一份 `install.sh` 和一份 `install.ps1`，不在四个任务中重复上传。它们和四个包都列入 `SHA256SUMS`，独立校验文件名、唯一性、大小及摘要，不写入桌面更新源，不生成 CLI 的 blockmap。
- macOS 和 Windows 将后端做成与 `app.asar` 并列的 `runtime.asar`，保留原安装器。统一调整 [runtime.cjs](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/runtime.cjs#L53) 中服务记录、后端入口和工作目录，以及 [packaged.cjs](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/test/packaged.cjs#L27) 的路径。工作目录必须真实存在。加载 JS 走归档，外部进程、原生库和辅助程序使用真实路径。把需按文件校验的 `ohbaby-exec` 整包外置，继续做签名前后校验，核对签名排除规则。实跑 rg、PTY、图片处理及 SSH。
- Linux deb 保留独立 Node 和普通目录，先验证同样的裁剪。Node 不能直接运行 Electron 的归档入口。只有实测 deb 安装仍慢才考虑合并 JS。首启不能全量解压。

## 2. 让官方脚本能只准备、不切换

改 [CLI 入口](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/bin.ts#L786)、[CLI 识别](../../../../packages/ohbaby-cli/src/install/install-method.ts)、[桌面探测](../../../../apps/ohbaby-desktop/src/cli-sync.cjs)、[Unix 脚本](../../../../packages/ohbaby-cli/install.sh) 和 [Windows 脚本](../../../../packages/ohbaby-cli/install.ps1)。

1. **认准安装。** 只认 App 所见 PATH 中第一份外部命令。给新版官方启动器增加可识别的只读查询能力，复用 CLI 的安装识别，返回来源、版本、安装根目录、数据目录和私有 Node 架构。查询不启动 TUI、服务、自动更新或数据库迁移。旧入口不试探未知参数。针对[真机探测超时](04-test-and-acceptance.md#为什么查版本也会慢)，在入口消费桌面启动凭据后、加载 Agent 前处理单独的 `--version` 和只读查询，其他参数组合仍走原解析流程。未安装、npm、来源不明、不同数据目录、同版或更高版本均不自动联动。目录用真实路径比较，不能要求安装目录和数据目录相同。
2. **精确取包。** 用户选联动后，App 从目标 Release 取清单和对应脚本，先核对摘要和“仅准备”能力标记，再以普通用户权限调用。脚本按明确版本和 CLI 架构取包，复用同一清单，验证后解压。用目标脚本固定的 Node 版本写 `node-version`，优先复用匹配的私有 Node。两种脚本的 Node 版本需在 CI 对齐。缺包、校验失败或架构不符就停止，不猜其他版本或改跑 npm。
3. **只准备。** 分支放在现有停服检查之前。只操作候选文件。缺少 Node 时也在独立临时目录准备。用配套 Node 实跑候选 `--version`，核对目标。准备超时按实测单独设定，不套用 PATH 探测时限。成功或失败均直接结束，不能落入完整安装、PATH 修改、旧 npm 卸载或写 `current` 的代码。
4. **短时持锁。** 临时目录在同一文件系统，每次独立。网络和解压不占锁。沿用脚本安装锁，锁内复核原安装仍在、原版本没变，再发布 Node 和 `releases/<目标版本>`。已存在且验证通过就复用。准备重试只允许移走已确认损坏的非活动候选，不覆盖当前版本或在用 Node。准备失败、锁忙或用户跳过，最多留下未激活文件。
5. **下次准备时清理。** 复用脚本清理逻辑，在后续准备时持锁移走确认过期的目录，释放锁后再删。保留当前版、上一版、本次候选和它们引用的 Node。忙、占用或归属不明就留下。不得因后台清理让用户等着重启。

终端主动执行 `ohbaby update` 仍只更新自己的安装，保留服务预检、确认、切换前复查。支持的平台复用预构建包。历史版本和未覆盖平台继续用原安装渠道，分界按首个具备该能力的发行版判断，不能用一次 404 判断。npm 全局安装沿用 npm。App 不调用完整的 `ohbaby update`。

## 3. 在现有更新窗选择范围

改 [update.cjs](../../../../apps/ohbaby-desktop/src/update.cjs)、[窗口与 IPC](../../../../apps/ohbaby-desktop/src/update-window.cjs)、预加载和[窗口内容](../../../../apps/ohbaby-desktop/src/update-window.js)，同步 [Web 更新入口](../../../../apps/ohbaby-web/src/ui/update/desktop-update.ts) 与现有翻译。主进程持有目标、选择范围和准备结果，窗口只能请求固定动作。

| 时点 | 用户看到什么 | 主进程做什么 |
| --- | --- | --- |
| 确认下载 | 联动时简短写明“同时更新 CLI”，可选仅更新 App | 并行下载桌面包和准备所选 CLI。桌面包失败时不交接 |
| 桌面包已好，CLI 还在准备 | “正在准备 CLI”及“仅更新 App 并重启” | 继续工作，不停服。准备结束也等手动重启 |
| CLI 准备失败 | “重试 CLI”及“仅更新 App 并重启” | 只重试该目标 CLI，保留桌面包 |
| 两端已好或无需联动 | 原来的重启入口 | 仅原先点过更新并重启、窗口从未关闭且未进入等待、失败或重试时自动继续一次 |
| 启动恢复 | “仅更新 App”和“退出” | 跳过 CLI 探测、准备与等待。已停服后的恢复重试也不再联动 |

探测尚无结论时不能当作没装 CLI 自动重启。探测超时按未能确认来源处理，不再等待，用户可只更 App。关普通窗口后转后台。点仅更 App、重试、换目标或取消后，旧任务的回调不能更新当前状态、改确认范围或补写联动记录。CLI 准备和停服确认分别处理。对已选仅更 App 的用户最多提示一次旧 CLI 可能打不开新数据。

## 4. 把切换放在新 App 首启

1. 旧 App 沿用任务检查、断开连接确认、停服、等待退出和清理复核。仍有活动任务或身份不明就停在原窗口。清理异常必须重新确认且只更 App。交接前再查一次，现场变化则取消本次交接，不能复用旧确认。
2. 用[已有原子写法](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/update/settings.ts#L6)覆盖 `update-pending.json`。只在本次联动已就绪时附带原版本、启动器位置、安装与数据目录、停服指纹及候选身份。目标版本沿用原字段。用准备完成时的目录文件标识核对候选，无法确认仍是同一份就跳过。候选路径从安装根和精确版本推导，不能把记录内容当命令执行。仅更 App 的记录不含联动信息。写失败不交接，明确取消时作废。
3. [main.cjs](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/main.cjs#L296) 在服务重试循环外先处理本地记录。原子移走待处理文件，仅成功取得记录的这次启动可以尝试切换。已消费文件不再读取。取不到记录就不切换。旧格式、旧 App 重开、版本不符或损坏都不能授权写入。保留 App 安装未完成的重试提示，不等旧 CLI 探测或进程结束。
4. 从 [script-uninstall.ts](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/install/script-uninstall.ts#L56) 提取现有安装锁，给 [CLI 构建](../../../../packages/ohbaby-cli/tsup.config.ts) 增加独立轻量入口。目标 App 从自带后端加载它，不加载用户目录里的 JS。锁忙、正在回收或检查失败就跳过，首启不抢锁。
5. 锁内只读复核当初选中的官方启动器标记和指向、实际安装根、数据目录、版本指针、候选与配套 Node。检查服务现场为 `clear` 且指纹相同。原指针仍匹配、目标更高且未取消，才同目录临时写入并原子替换 `current`。已是目标版直接结束。提交后按实际指针判断结果，释放锁。不扫 PATH、不联网、不启动脚本、不做全量校验或删除。不得靠超时放行仍能写指针的操作。
6. 本地操作已结束或跳过，再进入现有服务启动与 Web 校验。安装锁不能阻止其他入口抢先启动服务，继续依赖现有单实例和身份检查。旧服务占用时复用原启动提示的“重试 / 退出”，重试不再切 CLI。CLI 落后只在[关于页](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-web/src/ui/settings/AboutVersion.tsx#L93)按实际来源给出简短修复方式，脚本版可复制 `ohbaby update <App 版本>`。已修复就消失。不自动回滚程序或数据库，失败按 [Q4 恢复表](00-discussion.md#失败后怎么恢复)处理。

## 5. 发布和过渡

先在草稿验齐桌面包、元数据、CLI 包、脚本、摘要和签名。按原顺序发布依赖，CLI 先用临时 npm 标签发布。确认能按精确版本取得 npm 包和旧客户端使用的 jsDelivr 脚本，再公开 Release。验证公开附件和摘要后才移动 npm 的 `latest`。任一步失败就暂停后续发布，先修复可用性。

0.1.27 的旧更新器仍可能同步 npm 版、等待 300 秒并卸载散文件。新规则只能约束新版发起的升级。旧记录不触发二次安装。仍不支持只读识别的旧 CLI 要由用户按原渠道升级一次。用连续两次升级分别验收过渡期和日常路径。
