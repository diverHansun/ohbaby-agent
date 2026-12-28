# 下载完成后，App 和 CLI 怎么升级

2026-12-28，决策记录。代码基线为 `main@1e7eec88`（0.1.27）。[上一轮会话](https://chatgpt.com/s/cx_6b325169e6dc819181e0f58ec69f390d)已确认独立的 `runtime.asar` 和保留 Windows NSIS。本轮 Q1 至 Q4 均已确认。实施分四个阶段，按阶段验收。详见[实施方案与交叉审查](02-optimization-plan-and-change-scope.md)和[验收标准与真机记录](04-test-and-acceptance.md)。

## Q1 已确认 · 谁负责更新 CLI

App 只协调通过官方脚本安装的 CLI。对于 npm 全局安装的 CLI，App 只提示，不代为更新。CLI 不反向升级 App。

这项决定收窄了[上轮第八问](../../2026-12-27-upgrade-eligibility/improve-1/02-optimization-plan-and-change-scope.md#L138)中 App 自动同步 CLI 的范围。原有停服、复核和异常恢复规则继续适用。

## 决策摘要

- **Q2 已确认**。CI 统一构建、CLI 独立压缩、GitHub Releases 按需下载。
- **Q3 已确认**。CLI 没准备好时不停服。等待或失败后由用户重启，启动恢复时只更新 App。
- **Q4 已确认**。由目标版本的 App 在首次启动服务前切换 CLI，避免安装取消后只剩 CLI 升了级。

## 这 11 分钟花在哪儿

上一轮在 Windows x64 上记录了从 0.1.26 到 0.1.27 的一次升级。19:34:59 桌面包已下载，19:35:01 开始同步 CLI，19:40:01 才启动桌面安装器。npm 实际跑了 405.5 秒，其中一条依赖请求重试了两次。App 等到 300 秒就继续了，后面的 npm 耗时与安装器重叠，不能再加一次。

| 下载后的工作 | 上次耗时 | 要改什么 |
| --- | ---: | --- |
| 停服后等待 CLI | 300 秒 | 把联网、解压和版本验证移到旧版仍能用的时候 |
| 卸载旧 App | 约 76 秒 | 从首个归档版再往上升，才不用删旧版的两万多个散文件 |
| 解压、复制新 App | 约 109 秒、166 秒 | 归档后端，减少逐文件操作。实测安装时间后再评估安装器 |

0.1.27 的[桌面更新流程](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/update.cjs#L243)会在停服后调用 [CLI 同步](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/cli-sync.cjs#L94)，再复查、交给安装器。300 秒只限制等待，不能保证 npm 退出。把同一条 `ohbaby update` 改到后台也行不通。[CLI 会拒绝在 App 使用服务时安装](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/update/preflight.ts#L152)，脚本在改版本前还会复查。上次能完成，靠的是桌面安装器耗时够长。

## 谁更新谁

App 和 CLI 可以独立安装、卸载。App 自带后端，终端有自己的一份。共享服务是从其中一份代码启动的进程，同一个数据目录沿用现有单实例机制。它没有单独的升级包，换了磁盘文件也不会改变已运行的进程。

| 用户做什么 | 预期结果 |
| --- | --- |
| 只装 App，或没找到 CLI | 只更 App。不装 CLI、不改 PATH、不需要 npm |
| 在 App 中升级，当前命令指向已确认的官方脚本版旧 CLI | 默认一起准备同一目标版本。显示同步范围，可选仅更 App |
| npm 全局安装、来源未知、旧 CLI 不能报告安装方式 | App 只提示，不代装。只认 PATH 上实际生效的第一份，不越过它去改另一份 |
| CLI 已同版或比目标更新 | 不动 CLI。若新版服务已在运行，旧 App 仍按现有规则提示 |
| 执行 `ohbaby update` | 只更这一份 CLI。App 正在使用服务时仍提示退出。若停了前台服务，提示用原终端、原目录、原参数重开 `ohbaby serve`，不自动开放 Web |
| 停服清理异常 | 先中止，保留下载。沿用已有的重新检查和明确确认流程，只允许恢复升级 App。身份不明或进程仍活着时不能继续 |

0.1.27 的 [App 探测](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/cli-sync.cjs#L52)只能拿到路径和版本，不能据此推断安装方式。建议让支持新流程的 CLI 复用[已有识别逻辑](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/install/install-method.ts#L17)，只读报告安装方式、根目录和版本。安装目录与数据目录可以不同。

### 版本错开时，哪些操作还能用

- [App](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/runtime.cjs#L129)和[远程 TUI](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/bin.ts#L404)要求服务同版。App 还核对 Web 页面。遇到旧 CLI 抢先启动的旧服务，不强杀、不再开第二个。先保存工作，从原入口停服，再打开新版 App。
- [前台 ohbaby serve](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/cli/foreground.ts#L197)允许较旧 CLI 借用同版或更新服务提供的 Web。反过来不行。这个特例不代表旧程序能独立读新数据库。
- [已有旧程序打不开新库的记录](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md#L23)。恢复时优先升级落后的一端，不自动回退数据库。App 落后时保留无需启动服务就能更新的入口。CLI 落后时提示退出 App 后运行 `ohbaby update <目标版本>` 或按原渠道修复。

## Q2 已确认 · 按需下载预构建 CLI 包

CI 统一构建 App 和 CLI，按平台把独立 CLI 和依赖压缩成单独的包，随同版本的 GitHub Release 发布。App 只在协调官方脚本版 CLI 时下载它。只用桌面的人不多下载一份，单独用官方脚本的人也能用同一个包。npm 全局安装继续走 npm。

上一轮倾向于提前执行 `npm install`，担心预构建要另起一套发布流程。这次核对发现，[现有构建步骤](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/.github/workflows/desktop.yml#L98)已经在四种环境中准备好了 CLI 的生产依赖。[stage.mjs](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/scripts/stage.mjs#L44)按锁文件安装依赖，放入 CLI、Web、服务和执行器。生成 ASAR 前，直接从这份目录多产出一个压缩包即可。独立 CLI 仍由普通 Node 运行，不需要安装 Electron。

### 建议的实施细节

1. **发布时打包。** macOS 和 Linux 用 tar.gz，Windows 用 ZIP，复用[现有 Windows 解压逻辑](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/install.ps1#L451)对中文路径的处理。把包加入现有发布附件和 [SHA256SUMS 校验清单](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/scripts/check-desktop-release.mjs#L37)，不改桌面更新源的 `latest*.yml`。
2. **准备时只取所需版本。** App 已有明确目标版本，按该版本、系统和 CLI 配套 Node 的架构选包，不再用 `npm view` 查一次版本。校验摘要后解到独立临时目录，写入 `node-version`，用配套 Node 检查 CLI 版本。验证通过才放入 `releases/<版本>`，此时不改 `current`。私有 Node 版本符合时复用，缺失或版本变化时仍需准备 Node。包里不重复携带 Node。
3. **沿用官方脚本的安装布局。** 复用[安装脚本](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/install.sh#L567)的锁、目录、启动器和指针。独立安装和旧客户端仍有脚本入口。目标版安装脚本作为独立附件随 Release 发布，核对摘要和能力标记后才能用于“仅准备”。按 Q4，新版 App 在进程内切换，不为激活单独下载或执行脚本。

首轮覆盖现有桌面构建的 macOS ARM64、Windows x64、Linux x64 和 ARM64。Intel Mac、Windows ARM64 及历史版本的独立脚本安装保留原渠道。对明确支持的平台，下载失败或校验失败就报告 CLI 未准备好，不能偷偷改跑一轮 npm。如何继续由 Q3 决定。

### 发布时避免出现“查得到新版，下载不到包”

[第一轮发布顺序](../improve-1/02-optimization-plan-and-change-scope.md#L236)先发 npm，再公开 Release。[CLI 检查最新版](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/update/version-check.ts#L75)会先看到 npm 新版，可能遇到尚未公开的附件。直接颠倒顺序也有问题，旧 App 看见新版后会按[精确版本取安装脚本](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/cli/commands/update.ts#L61)。

建议先验齐草稿附件，确保四份 CLI 包列入[构建上传与摘要生成](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/.github/workflows/desktop.yml#L175)和发布校验。然后用[临时 npm 标签](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/)发布 `ohbaby-cli`，暂不移动 `latest`。确认精确版本和旧脚本地址可用后公开 Release。验证公开附件可下载且摘要一致，再让 `latest` 指向新版。这里调整的是推荐版本的可见时机，原有 npm 依赖发布顺序不变。

### Mac 上的临时试验

使用 0.1.27 的 `dist/stage/node_modules`，在归档时排除 `*.d.ts`、`*.map`，得到 53.3 MiB 的 tar.gz。解压后有 16,652 个文件。用同一个本地包分别解到三个空目录，解压耗时 1.44、1.49、1.57 秒。每次计算 SHA-256 约 0.12 秒，执行 `--version` 约 0.22 秒。这些耗时不含下载、启动服务或切换版本。

另用脚本指定的 Node 24.22.3 从解压目录启动 0.1.27，验证了版本、原生模块加载、rg 执行、前台服务启动、Web 首页响应和停服清理。这次 Mac 实验未覆盖完整 TUI、SSH 和签名发行包。Windows 和 Linux 的数据单列在[真机记录](04-test-and-acceptance.md#真机记录)。裁剪范围要用真实安装包验证，不能只看 `--version`。

这个方案省去了用户机器上的依赖解析和逐包请求。代价是每次都下载完整压缩包，npm 缓存很热时不一定更快。Windows 仍要写入大量文件。优先在同一台 Windows 机器上比较预构建包和当前脚本从开始准备到 CLI 可用的时间，再决定是否值得合并 JS 文件。

参考同级项目 `codex/scripts/install/install.sh` 的版本目录、校验和切换方式，以及 `opencode/install` 按平台直接取成品包的做法。暂不引入单文件可执行程序、增量补丁或共享运行时管理器。

## Q3 已确认 · CLI 尚未就绪或准备失败

1. **正常情况一键升级。** 桌面包下载完成时只判断一次。用户点过“更新并重启”、更新窗口未关过，且 CLI 已就绪或无需协调，就按原流程检查任务和连接。
2. **准备期间不停服。** CLI 还在下载、解压或校验时，用户可以继续工作，或点“仅更新 App 并重启”。
3. **失败时保留桌面包。** 提供“重试 CLI”和“仅更新 App 并重启”。只重试同一版本的 CLI。关掉普通更新窗口就是稍后处理。
4. **等待后手动重启。** 等待、失败、重试或[关窗转后台](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/test/update.test.cjs#L80)后，即使两端都已就绪，也要等用户点击重启。
5. **本次范围由用户决定。** 选了仅更新 App，迟到的 CLI 结果不得覆盖停服确认、改变安装范围或在重启后补装。
6. **启动恢复只更新 App。** [恢复窗口](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/update-window.cjs#L120)不等待 CLI，提供“仅更新 App”和“退出”。

在原更新窗口内切换状态，文案只写当前情况和必要的下一步。仅更新 App 时可提示“旧版 CLI 可能无法打开新版数据”。不为等待、重试或跳过 CLI 另开弹窗。保留必要的停服和异常清理确认。

## Q4 已确认 · 切换顺序和失败恢复

1. 先安装 App，再切换 CLI，最后由新版 App 启动或复用共享服务。
2. 仅当用户选择联动时，目标 App 首次启动才在进程内调用 CLI 共享安装模块，切换版本指针。
3. 复用安装锁。锁忙或复核未通过就跳过，不抢锁、不覆盖。
4. 复用现有升级记录，每次联动只允许一次自动切换尝试。
5. 分别判断 App 和 CLI 的实际安装结果，不自动回滚程序或数据库。
6. CLI 切换失败不阻止 App 尝试启动，只在“关于”页简短提示。
7. 服务启动失败复用原恢复窗口。旧版服务占用时，引导用户从原入口退出旧服务后重试。

### 三种顺序的取舍

| 什么时候切换 CLI | 好处 | 主要代价 |
| --- | --- | --- |
| 旧 App 停服后，交给系统安装器前 | 终端能更早用上新版 | 桌面安装失败或被取消时，CLI 已经升级。若新 CLI 迁移了数据库，旧 App 可能打不开 |
| 目标 App 首次打开，启动服务前（已选） | 确认新版 App 已经能运行，继续遵守停服后才切换的规则 | 新服务若启动失败，CLI 可能已经切换。安装期间旧服务也可能抢先启动 |
| 新服务和主窗口就绪后 | 新服务起不来就不切 CLI，切换不占用启动时间 | 要允许服务运行时改指针，增加一种例外。若新服务已经迁移数据库，留下旧 CLI 也不保证能打开新库 |

### 正常升级

1. **备齐再停。** 旧 App 和服务继续工作。按 Q2 下载和验证候选，按 Q3 确定范围。临时目录每次独立，准备期间不改启动器、PATH 或 `current`，也不动用户数据库。目标 CLI 通过版本检查后才放入 `releases/<目标版本>`。
2. **结束旧服务。** 沿用[任务和连接检查](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L250)。有未完成工作就等待，断开其他连接前明确确认。核实进程已退出、清理结果有效，交接前复查。若本次停服清理异常，中止并保留下载，按原规则重新确认后只更 App。
3. **交给系统安装器。** 复用 [update-pending.json](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/update.cjs#L12)，每次交接前原子覆盖。只有用户选择联动且候选已验证时才记录待切换信息，绑定目标版本、原 CLI 版本、已核实的安装目录、数据目录和停服记录指纹。仅更 App、恢复升级或明确取消时，旧的联动信息作废。若无法可靠记录本次范围，不交接，保留重试入口。
4. **目标 App 首启，只尝试一次。** 在本次启动中读出并消费联动信息，成功消费后才允许写指针。旧版 App 重开、目标不符、缺失或损坏的记录都不能授权切换。旧格式只核对 App 结果，CLI 的实际版本留到关于页查看，不能触发安装。中断后不自动重放，实际版本以安装目录的 `current` 为准。
5. **切换 CLI。** 从 CLI 安装模块抽出[已有的安装锁](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-cli/src/install/script-uninstall.ts#L56)，让新版 App 在进程内调用。同一把锁拿不到就跳过，不抢锁。锁内复核原安装、数据目录、候选和[停服现场](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/packages/ohbaby-server/src/runtime/daemon/startup-records.ts#L660)。已是目标版就结束。只有指针仍为原版本、目标更高、现场未变且启动未取消时，才在同一目录写临时文件，原子替换 `current` 后放锁。其他情况保留现场。
6. **启动服务。** 等本地切换明确结束或跳过，再由 App 使用自己的后端启动或复用同版服务，沿用[身份和 Web 页面验证](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/runtime.cjs#L461)。更新成功不弹窗。前台 `ohbaby serve` 仍由用户从原入口恢复。

这次切换只影响下次执行的 CLI 命令，已经运行的进程不会换版本。不要在启动时执行完整安装脚本、联网、重做解压或清理目录。旧版本清理推迟到下次准备，保留当前版、上一版、本次候选及所需 Node。安装锁和服务启动锁独立，仍须处理其他入口抢先启动的情况。

[当前启动流程](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/main.cjs#L296)并行执行 `previousUpdate()` 和 `startRuntime()`。实施时拆开待切换记录和事后提示。普通启动不等 CLI 外部探测；有联动记录时，本地切换在服务启动前只执行一次，不能放在每次启动重试都会调用的函数里。关闭启动窗仍取消启动，未提交时放弃切换，已提交则保留实际结果。不允许用超时直接放行仍可能改写指针的操作。

### 失败后怎么恢复

| 发生什么 | 如何继续 |
| --- | --- |
| App 安装失败、取消或中断 | CLI 仍指向原版。原更新窗口还在就用“重新打开”。旧版能启动就重试更新。若已无可用 App，从发行页重新安装，不能承诺系统安装器自动还原 |
| 安装后没有立即重启 | 保持原 CLI，直到目标 App 首次打开。期间用户已改装、卸载或换过版本时不覆盖 |
| 已消费记录后崩溃，或锁忙、候选缺失 | 不自动补切。App 按原规则尝试启动。CLI 落后时复用[设置中的关于页](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-web/src/ui/settings/AboutVersion.tsx#L93)给出修复指引，不弹窗 |
| 写指针时中断，或写完后崩溃 | 读取实际指针。指向目标版就保留，指向旧版就按未切换处理。无法确认时不猜版本，用官方安装脚本修复 |
| 安装期间旧 CLI 启动了旧服务 | 不强停、不起第二个服务。用原启动提示显示“请先退出旧版服务，再重试”，提供“重试”和“退出”。重试只重新连接或启动服务 |
| CLI 已切换，新服务启动失败 | 保留实际版本，沿用启动重试。数据库或服务比 App 新时走只更新 App 的恢复入口。没有更高版本且同版损坏时，引导从发行页重装。不要自动降级程序或回滚数据库 |

若只是 CLI 落后，退出 App 后用 `ohbaby update <目标版本>` 追齐。命令本身已损坏时才引导使用官方安装脚本。CLI 已更新或用户明确选择仅更 App 时，不重复弹出提醒。

### 评审分歧

Gemini 支持启动服务前切换。Opus 更看重启动失败时保留旧 CLI，偏向服务验证成功后切换。两者都建议在进程内复用安装锁，避免退出或超时后另一个脚本仍在改指针。已确认采用前者，沿用现有停服规则，不增加运行中切换的特例。

## 平台验证

[构建配置](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/electron-builder.config.cjs#L80)当前把后端依赖整棵复制到外部目录。[后端启动方式](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/src/runtime.cjs#L155)决定归档能不能直接用。[Electron 的 ASAR 说明](https://www.electronjs.org/docs/latest/tutorial/asar-archives)解释了虚拟目录与真实路径的区别。

| 平台 | 证据与下一步 |
| --- | --- |
| Windows | 上轮临时实验把后端 26,075 个文件归为 21 个。保留 NSIS。实测卸载、解压、复制和安装后启动，不能把 351 秒全算成节省 |
| macOS | 本轮在 Apple Silicon 上，用 0.1.27 的 stage 和 Electron 45.8.2 临时归档。原 node_modules 有 26,068 个文件，实验产物为 1 个归档和 16 个外置文件。调整临时测试副本里的资源路径后，版本、原生模块、图片处理、共享服务启动、Web 校验及升级停服通过。rg 从归档路径启动报 ENOTDIR，指向解包路径后通过。仍要测签名版更新、PTY、SSH 和实际耗时 |
| Linux | deb 包为避开 GLib 与 sharp/libvips 冲突，使用独立 Node。本轮在 Mac 上用普通 Node 24.20.0 直接运行归档入口，报找不到模块。保留 Linux 的独立 Node，先裁剪确认无用的声明与映射文件，实测 deb 安装。仍慢再试构建时合并 JS。不能把 Mac 试验当成 Linux 验收，也不能在首次启动时全量解压 |

打包时还需调整 [ohbaby-exec 校验路径](https://github.com/diverHansun/ohbaby-agent/blob/1e7eec887159ecafb79c0b0d40e012d08c8541b3/apps/ohbaby-desktop/electron-builder.config.cjs#L104)，保留签名前后校验。原生库、rg、PTY 辅助程序和远端执行器等需要真实文件的资源放在归档外，逐项实跑。

## 评审和验收

对照同级项目的 `kimi-code/apps/desktop/src/main/release/updater.ts` 和 `deepseek-harness/apps/desktop/src/update-coordinator.ts`，保留下载完成、确认重启和系统安装交接三个时点。DeepSeek 的 `apps/desktop/cli/dsh` 借用已装 Electron，卸载桌面会影响这个入口，不适用于需要独立保留的 CLI。

参考同级项目 `codex/scripts/install/install.sh` 的做法，先验证候选，再更新版本指针。结合本项目共享服务的限制，保留原有停服和进程身份检查。

验收时同机连续升两次。0.1.27 升首个优化版仍用旧更新器，可能仍等 300 秒，也仍需卸载散文件。第二次才是日常升级。记录下载完成到可用、确认重启到可用、实际停服到 Web 校验成功三段时间，单列用户等待、系统授权和 CLI 准备耗时。首轮硬条件是停服后没有 npm 联网等待，普通启动不回退；45 秒仅作上轮提出的日常停机目标，按平台实测再定。

重点复测 CLI 包下载卡住或校验失败、重试时改选仅更 App、停服确认时 CLI 才就绪、安装器取消、更新后没有立即重启、准备进程残留、原指针已变、旧服务抢先启动、CLI 切换中断、异常清理、旧库与新库错位。对每项都检查实际 App 版本、CLI 指针、服务版本和用户能否恢复工作。
