# S4 · 跨目录写入、撤权与结果核查

[阶段索引](../../README.md) · [协议和回滚](../02-optimization-plan-and-change-scope.md#协议兼容与回滚) · [验收表](../04-test-and-acceptance.md)

主责 P09、P10、P11、P16。等 S2 的真实路径和 S3 的审批依据稳定后再接入。假设 w1 是本轮起点，w2 是同设备已选目录，x 在两者之外。一次写入必须能说明谁发起、哪条授权覆盖、最终写到哪里。

## S4 已确认的八项规则

[00](../00-discussion.md) 已确定同设备普通读取、工作区内外写入和敏感资源的三档规则，[S1](S1-session-diagnostics.md) 已确定取消与写入结果未知的展示方式。用户已确认 S4-1 至 S4-8。[01](../01-problem-analysis-and-current-state.md) 有本机和执行器管道的 78 次预览对照及模拟核查记录。下文均为方案，尚未实施。

| 编号 | 现在怎么做 | 问题 | 已确认行为 |
| --- | --- | --- | --- |
| S4-1 · 多工作区 | 本机取同一文件系统的全部有效目录，远端只取起点 | 从 w1 预览 w2 被拒，显式选 w2 却成功 | 同一根会话、同一设备账号按真实写入目标取有效授权。w1 决定相对路径和调用归属，w2 覆盖普通写入。重叠时优先最具体的有效目录 |
| S4-2 · 工作区外写入 | 宿主按旧根先拦截，已有精确授权逻辑没有机会判断 | 批准文件和批准目录的范围容易混淆 | 对 x 只批准本次规范文件和必要的父目录。普通外写可显式记住同一工具及目标，不能借此写相邻文件、执行 Shell 或扩大工作区。原路径或真实目标敏感时，前两档仅审本次，Full access 按表处理 |
| S4-3 · 只看差异 | 内置 Write、Edit 的 dry_run 也按写入申请 | 本机预览 x 要审批，远端甚至无法预览。用户还没有要求落盘 | 本机和 SSH 的内置纯预览按实际读取处理，普通目标免审，敏感目标在前两档逐次审核，Full access 按表处理。无建目录、提交、写入记录或写授权。正式执行重新判断 |
| S4-4 · 覆盖与冲突 | 已有 FileVersion、锁和原子提交 | 跨目录授权接入时可能漏掉原文件变化或预期新建的文件已出现 | 保留现有完整版本校验和不存在条件。无需统一强制先 Read。发现已知冲突或链接改指就停，不用 Full access 覆盖冲突 |
| S4-5 · 建目录及兼容 | 现有递归 mkdir 能复用已存在的目录，文件提交缺批准时的父目录身份 | 原路径没变也可能已经指向另一个同名目录 | 仅新增跨根正式文件写需要 fs.parentIdentity。仅建已列出的缺失层，逐层确认，失败保留已建目录并说明。旧端只暂停依赖该能力的操作 |
| S4-6 · 撤权 | 当前调用主要跟踪起点授权 | w1 仍有效而 w2 已移除，不能只查 w1。无关目录变化也不应误伤任务 | 起点和实际采用的目标授权都要有效。准备期可重算覆盖，发送后不得切换授权继续。重加同路径视为新授权。只停止受影响的请求 |
| S4-7 · 取消或断线 | 发送端能区分末帧，提交前已登记 pending | 取消不保证文件没写入，建目录和文件提交也有不同结果 | 以是否交出可提交数据及最终回执为准。未交出则文件未提交，已交出无可信回执则未知，已确认结果保留。目录副作用单列，禁止自动重放 |
| S4-8 · 核查与恢复 | 已有 Read + verify_write、原会话绑定和内容摘要 | 内容一致无法证明写入者，工作区被移除后旧编号不能迁移 | 原起点仍有效时，按当前权限重新核准读取，核对同一目标。区分吻合、不同、无法核查。起点消失保留原记录，不扩大 Rewind 或 Undo |

## P09 · 保留起点，按实际目标找授权

| 场景 | 使用的依据 | 不允许发生 |
| --- | --- | --- |
| w1 内普通写 | w1 当前授权 | 为读取过的其他目录添加写权限 |
| w1 发起写入 w2 | w1 决定相对路径和调用归属，w2 提供目标授权 | 把 w2 改成默认工作目录，或仅凭两个路径同名判断为同一设备 |
| w1 发起写入 x | [00 的外写规则](../00-discussion.md#审批规则)，核准到具体目标与必要父目录 | 注册新工作区、授权同级文件，或因 Full access 跳过版本复核 |
| 目标实际指向敏感资源 | 优先使用敏感资源规则 | 因原始路径位于已选目录而免除敏感审批 |

[session-workspaces.ts](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L62) 按根会话提供有效目录和撤权信号。[TargetBinding](../../../../../packages/ohbaby-agent/src/execution/targets.ts#L179) 保留起点，在同一 fsId 内动态取得有效根。[currentRoots、coveringRoots、recheckBoundary](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts) 返回实际采用的授权依据。嵌套目录优先取最具体的有效覆盖，依据失效时重算。无关目录重排不能让正在进行的请求失效。

**S4-1、S4-6 的依赖范围。** 复用 [replaceDirectories](../../../../../packages/ohbaby-agent/src/services/session/remote-binding.ts#L131) 分配的目录 ID 和 [invalidateSessionTargets](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L62) 的撤权信号。不要加一张授权表。w1 是起点，w2 是具体写入依据时，两者都检查。只用 x 的单文件批准时，不依赖无关的 w2。选中目录不等于整个设备可写。用确定的目录 ID 和授权实例比较，不依赖目录排列顺序。

**S4-2 的批准内容。** 保留 [fileGrantKey](../../../../../packages/ohbaby-agent/src/permission/matcher.ts#L348) 和 [decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L497)。人工与 AI 使用同一份设备、工作区、原路径、实际目标、新建或替换及缺失父目录信息。两条路径相同可只显示一次。敏感正文不得在获准前进入预览。普通外写明确选 Always allow 才复用，限定同一根会话、起点授权、工具、操作、文件系统和规范文件。后来又要创建缺失父目录时，原单文件许可不自动覆盖新建目录。Full access 仍校验设备、目标和版本。

**S4-3 的预览边界。** [createPermissionContext](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1402) 目前按工具登记的 fileAccess 决定操作。[Write](../../../../../packages/ohbaby-agent/src/tools/write.ts#L62) 与 [Edit](../../../../../packages/ohbaby-agent/src/tools/edit.ts#L87) 在执行阶段才分开预览。只为已登记的内置工具和布尔值 `dry_run=true` 识别纯预览，保留角色限制及原有拒绝规则。复用只读目标核实，已存在的普通文件可取生成差异所需的旧文本。新文件只预览拟写内容，必要时利用已有元数据说明缺少父目录。无需为预览单独遍历目录。预览分支不取得 approvedWrite，也不调用写入专用的路径授权。正式请求重算目标、授权和原版本。其他工具、外部插件及 Shell 中名为 dry-run 的参数不享受此例外。

## P10 · 将一次批准落实到文件

1. [authorizedFiles](../../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts) 和 [remoteFiles](../../../../../packages/ohbaby-agent/src/execution/remote/files.ts) 使用已批准的规范文件、原版本或预期不存在、缺失的父目录列表。预览不建目录。明确拒绝后不得发送 mkdir 或上传帧。
2. 新增跨根文件写入先确认 `fs.parentIdentity` 能力。旧端缺少能力时在首个副作用之前报告需升级，原单根写入不受影响。Shell 内部写入没有文件协议的身份保证，显式输出仍由 S3 判断。
3. [ensureWritableParent](../../../../../packages/ohbaby-agent/src/tools/utils/files.ts#L17) 为受约束的跨根写入选择逐层、非递归的 mkdir，不直接复用现有递归及忽略 EEXIST 的逻辑。[fs::run](../../../../../packages/ohbaby-exec/daemon/src/fs.rs#L192) 核对父目录身份后仅建下一层，返回新目录的规范路径与身份。将回执用于下一层或最终文件，意外已存在、改指、同名替换或没有回执都停止。已创建的目录如实报告，不递归回删。
4. [write::run、Upload::stage、publish](../../../../../packages/ohbaby-exec/daemon/src/write.rs#L23) 在暂存前与提交锁内校验规范目标、真实父目录身份和原版本。单文件使用真实父目录作为传输范围。目录身份采用设备与文件标识，避免用创建子项后会改变的目录时间判断。无法可靠识别时拒绝新增跨根写入。
5. [Write](../../../../../packages/ohbaby-agent/src/tools/write.ts#L202) 和 [Edit](../../../../../packages/ohbaby-agent/src/tools/edit.ts) 保留安全错误及核查信息。写入已确认但本机记录更新失败时显示警告，不能把成功写入再执行一次。

**S4-4 的冲突检查。** [writeWithFileHistory](../../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L592) 已比较批准的旧版本与锁内看到的版本。继续使用现有写入队列和执行器的提交锁。预期新建用不覆盖方式提交，预期替换要比完整版本。已知目标变化时返回冲突，不能把新看到的版本直接当作批准版本。保留既有 Write 与 Edit 各自的内容和类型约束。执行器的锁仅协调遵守该协议的写入，Shell 内部命令不享有同等保证。

**S4-5 的最小改动。** [inspectBoundary](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L155) 现在只为缺失目标寻找最近的现有祖先。新增的跨根写还需核实已有文件的直接父目录。[sameParent](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L251) 允许其他操作补齐路径。跨根写只采信本次 mkdir 已确认的目录，不能看到路径出现就算本次创建成功。若本次已经建立上层目录、下一层失败，保留已确认的层数或路径。[Write 的现有错误处理](../../../../../packages/ohbaby-agent/src/tools/write.ts#L63) 在建目录结束后才开始捕获错误，需同时覆盖建到一半的失败。当 w2 与 w1 并列时，直接从 w2 写 w2 走原单根协议，从 w1 写 w2 或 x 才是跨根。若 w2 嵌套在 w1 内，选择最具体的授权不改变原传输范围。纯预览不要求写入协议升级。

## P11、P16 · 撤权、失联与核查

沿用 [ExecClient.pump、finish](../../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L279) 和 [submitRemoteWrite](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L66)。先检查起点和目标授权实例，再发送每一帧。撤销某次调用只终止它依赖的工作，不能关闭其他会话共用的通道。

**S4-6 的重新判断时机。** 在任何副作用发生前，若起点有效、目标授权变化但仍有其他有效覆盖，可以作废原判断后重新计算。没有剩余依据则停止本次调用，不自动改为工作区外写。起点移除始终停止。已交出 mkdir 或上传数据后，不改挂另一个授权继续发送。已交给操作系统的行为不能靠撤权撤回。仅更换默认目录且 w1 仍有效时，本次相对路径不会重新解释。

| 时间点 | 宿主处理 | 给用户的结论 |
| --- | --- | --- |
| 排队、待批、已批未发 | 停止发送，作废原决定。同路径重加产生新授权实例 | 目标文件未写入 |
| mkdir 已交出但回执丢失 | 不创建后续层，不开始文件上传 | 目录可能已经创建，文件尚未提交。不能为目录伪造文件核查编号 |
| 上传中，尚未交出可提交帧 | 撤销剩余帧，原通道可用时发取消，保留清理状态 | 本次文件未提交，已建目录单列 |
| 内联写入或最后一帧已交出，缺少可信回执 | 继续等待可取得的回执。失联后保留 pending 和原编号 | 写入结果未知，禁止自动重放。取消、超时或撤权均不能抹去这一事实 |
| 已收到最终回执 | 保留已确认结果，迟到的取消不反转结果 | 按实际回执展示 |

显式 Read 携带 `verify_write` 时按 [verifyRemoteWrite](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L154) 重新授权，匹配原 session、起点工作区、fsId、路径和 pending 编号，核对稳定版本下的完整长度与摘要。当前内容吻合不能证明是哪一次写入造成的。原起点被移除后不得把编号迁到新工作区。保留原核查记录，不扩大 Rewind 或 Undo 范围。

**S4-8 的两个撤权例子。** w1 发起写 w2，结果未知后只移除 w2，若 w1 及原设备仍有效，核查走 S2 当前读权限。它不能取回 w2 的写权限。若移除的是 w1，即使 w2 仍在，也不能改用 w2 核销原编号。原会话断开后恢复且起点 ID 仍在，可以重新授权核查，不能恢复或重发旧写请求。内容不同继续保留 pending，吻合则按现有 verified 记录当前内容已经核实。核查本身失败不改变原记录。

### 取消与移除起点交错

目标操作的投递状态和整轮取消分别记录。`pending` 在上传之前就已插入，不能单靠数据库里存在这行判定末帧已发。宿主用本次调用的交付记录在取消定稿前判断是否可能提交。可提交帧已交出且没有最终回执时，原调用带上核查编号与禁止重放的安全输出，即使终态是 cancelled 也要保存。缺少回执不等于文件已写入。已收到回执时以回执为准。

原起点仍有效时给出原路径及 `verify_write` 用法。起点已移除时保留 pending，明确告知结果未知、原工作区不可用、该编号当前无法核查。不能推荐在重加的目录复用旧编号。普通 Read 只能反映当前内容。仅在原绑定仍有效时，环境提醒才提供路径和核查方式。不能向新绑定泄露旧路径或迁移编号，提醒也不能代替原卡片上的结论。已定稿后移除起点，不改历史事实，实际核查时再次校验绑定。若晚到回执已使记录不再是 pending，按 [S6 的结果说明](S6-integration.md#工具卡如何保持一致) 区分已提交、已核实和当前无法核查。只有仍待核查且匹配的记录才读取当前文件摘要。

## 复审后的实现取舍

Opus 5.6、Gemini 4 Neon 各进行一次独立纯文本复审，工具调用均为零。两方均认可 S4 的产品规则。[隔离对照](../01-problem-analysis-and-current-state.md) 复核了授权键和预览路径的问题。

### S4-2 · 文件许可不包含重建目录

[精确键](../../../../../packages/ohbaby-agent/src/permission/matcher.ts#L348) 不记录缺失目录。[decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L517) 与 [Permission Manager](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L553) 都会查已有许可，Manager 还会[处理同键等待请求](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L440)。只改其中一个查找点不足以隔离建目录。

建议在生成授权键之前处理这一项。工作区外需要额外批准创建父目录时，前两档将必要目录和文件合并为一次审批，不带可复用键，不提供记住选项。目录已有时仍可记住普通单文件操作。保留原有单文件键，不将目录列表写进键，也不把 Always allow 转成目录规则。已有明确覆盖建目录的独立授权和 Full access 仍按原规则处理。

本机和远端均核对实际依赖的起点授权。远端沿用现有 workspaceGrant。本机 [bind](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L212) 当前只给路径，不能假定已持有远端的实例标识。与 S3-8 共用失效处理。[工作区变更](../../../../../packages/ohbaby-agent/src/services/session/workspace-move.ts#L116)成功提交后，按根会话和实际移除的目录作废相关许可，保留未移除目录的许可。只比较调用前后的路径列表会漏掉先移除再加回的情况。若不能确认授权连续性，就不复用。无需额外持久化授权表。

### S4-3 · 一次判定贯穿预览

[withFileAccess](../../../../../packages/ohbaby-agent/src/tools/utils/file-access.ts#L65) 的排队、解析与调度器使用同一份可信预览判定，按读登记目标。Edit 只预览已存在的文件。Write 遇到新文件，用 targetPath 确认拟写路径仍等于本次核准目标，不能转而授权祖先。两者均复用只读文件检查和已有内容处理。进入纯预览时就分开路径解析，不能等生成差异时才分支。

保留 [authorizedFiles](../../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L145) 对只读调用的写入拒绝。不经建目录、写入记录、上传或发布分支。沿用已有调度顺序，不因预览另建锁，也不为本轮拆除已有的并发保护。正式执行独立取事实。

### S4-5 · 只在确实跨根时核对新能力

先按规范路径判断本次远端写入能否留在原有单根范围，再看要用哪条工作区授权。目录编号不同本身不构成跨根。旧端的 [fs.mkdir](../../../../../packages/ohbaby-exec/daemon/src/fs.rs#L192) 可能忽略新字段，所以宿主必须在第一次建目录或上传前确认能力，不能发送一次看看结果。

只给受约束的非递归 mkdir 和 writeAtomic 增加父目录身份。每步 root 都是当前已核实的父目录，目标限一个直接子项。创建前后核对，成功回执中的新目录身份用于下一步。已有文件或没有缺失层时直接使用审批时核实的父目录。暂存前、提交锁内再查。路径检查只能降低替换风险，不保证文件系统事务隔离。本机沿用本机文件能力与版本检查，不依赖执行器协商。

## 通过条件

- 在 [宿主管道](../../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts) 与 [会话管道](../../../../../packages/ohbaby-agent/src/execution/remote/session.e2e.test.ts) 注入上表各个时点。逐帧核对是否越过撤权、是否重放、另一个会话是否继续可用。包括空文件、分块文件、逐层目录替换和同路径重加。
- 对 P18 联验 [S6](S6-integration.md)。组合测试 w1 发起写 w2、末帧已发、移除 w1、取消及断线。核查编号能从原调用找到，未知写入不展示成功 diff，实时和历史均保留已知结论，后续动作以当前绑定为准。验证当前内容相同、不同、无法核实三种结果。
- 回退时关闭新增跨根写入口，保留待核查数据。禁止靠重复提交验证回退。
