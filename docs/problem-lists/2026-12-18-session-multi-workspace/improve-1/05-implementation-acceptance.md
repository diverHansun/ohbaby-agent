# 05 · 本地多工作区实施与验收

2026-12-19，在 macOS 上从 `main@5ca1e43d` 开始实施。验收依据为 [04 测试与验收](04-test-and-acceptance.md) 和 [Web 交互设计](../../../ohbaby-web/2026-12-19-session-multi-workspace/README.md)。

## 实施结果

一个会话可保留一个主目录和多个附加目录。主目录决定会话归属、下一轮的默认工作目录与项目指令。增加或访问附加目录时，工具沿用主目录的运行实例。移除目录会撤销这份工作区授权，若它仍在另一个已选父目录内，父目录的授权继续生效。

| 阶段 | 验收内容 | 主要回归测试 |
| --- | --- | --- |
| S1-1 至 S1-8 | 子目录不再合并到 Git 根。软链接别名去重，队列和终端沿用实际目录，项目配置仍可从仓库根加载 | [实例](../../../../packages/ohbaby-server/src/runtime/instance-store.unit.test.ts)、[项目配置](../../../../packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts)、[启动与恢复](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.integration.test.ts) |
| S2-1 至 S2-16 | 保存整组选项、旧 Move、并发交接、首次发送、空会话复用、归档、Fork、目录失效与旧库升级 | [工作区更新](../../../../packages/ohbaby-server/src/coordination/session-workspace-move.unit.test.ts)、[首发](../../../../packages/ohbaby-server/src/app/create-app.unit.test.ts)、[归档与重定向](../../../../packages/ohbaby-server/src/runtime/daemon/archive-server.integration.test.ts) |
| S3-1 至 S3-15 | 主会话、子代理和 Side Chat 使用实时选择。Bash 的 `cwd` 只影响本次调用。重试、审批、后台任务和 Rewind 仍按原会话核对权限 | [工具调度](../../../../packages/ohbaby-agent/src/tools/files.scheduler.integration.test.ts)、[Bash](../../../../packages/ohbaby-agent/src/tools/bash-cwd.integration.test.ts)、[切主与恢复](../../../../packages/ohbaby-agent/src/adapters/session-project-move.integration.test.ts)、[跨实例任务](../../../../packages/ohbaby-server/src/runtime/daemon/global-single-serve.integration.test.ts) |
| S4-1 至 S4-3 | Files 用所选目录和相对路径定位文件。移除 B 后拒绝访问，迟到的预览被丢弃，A 的监听继续生效 | [Files 接口](../../../../packages/ohbaby-server/src/app/session-files.integration.test.ts)、[事件投递](../../../../packages/ohbaby-server/src/coordination/session-files-delivery.unit.test.ts) |

## 联合验收

用隔离的用户目录、SQLite 库和编译后的 CLI 启动 `serve`。这组测试用本地兼容接口按预设顺序发出工具调用，便于控制消息排队和切主的时机。文件、Shell、后台进程、审批、队列交接与服务重启均在本机实际执行。

1. 在同一仓库选 A、B 两个子目录。第一轮分别向 A 和 B 写文件，在 B 执行 `npm test`，再省略 `cwd` 执行 `pwd`。两个文件内容正确，没有审批。最后一次命令回到 A，实例列表没有 B，提示只含 A 的项目指令。
2. 从 A 在 B 启动后台任务，暂缓本轮的模型回复。再发一条消息，随后将 B 设为主。释放回复后，数据库里前两条消息归 A，排队消息只在 B 执行一次，新一轮加载 B 的指令。
3. 移除 A，以新客户端重新打开 B。Files 只显示 B，直接请求 A 得到 `WORKSPACE_NOT_SELECTED`。通过 B 停止原任务成功。尝试写入 A 触发审批，拒绝后目标文件不存在。
4. 重启 daemon，重新打开同一会话。主目录仍是 B，附加列表为空，Files 仍拒绝 A。下一轮运行 `pwd` 得到 B。

还从子目录用伪终端启动普通 TUI，发送消息后退出，再用 `--continue` 运行一轮。两次使用相同的会话 ID，SQLite 中只有一条会话，执行目录一直是该子目录。另行验证了 `serve` 启动、重复启动复用与重启，以及两个子目录实例同时使用仓库根的 `.env` 和各自的 `AGENTS.md`。

## Web 端到端与视觉复核

浏览器连接编译后的同一个 `serve`，不同页面分别注册客户端。用脚本控制网络顺序，另在 Codex 内置浏览器开两个标签页，实际操作弹窗、切主和 Files。

| 场景 | 观察结果 |
| --- | --- |
| S4-4、S4-5、S4-7、S4-12 | 草稿取消和重复添加不会新建会话。同名目录直接显示 `repo/client/src`、`other/client/src` 和 `server/src`，悬停可见完整路径。另一页撤销目录后，编辑框提示列表已变更，保存按钮禁用。被移除目录的预览清空，其余目录的预览和展开状态保留。 |
| S4-6、S4-9、S4-10、S4-13 | 分别延迟推送、保存请求和保存响应。两页最终都与后端最后一次成功保存的选择一致。旧响应不会撤销新选择。另一个窗口已修改时，失败的保存也不会恢复旧列表。重连能恢复漏掉的更新，目录没变时保留编辑。 |
| S4-8 | 键盘可切主，Esc 可取消。390 × 844 触屏下每个附加目录都能直接切主。1280 × 720 同时展开侧栏和 Files 时，原布局只剩文件夹图标和数量。调整后权限和工作区在上行，模型和发送在下行，关闭 Files 恢复一行。系统偏好设为深色时，Web 沿用现有浅色主题，未验证独立的深色配色。 |
| S4-11 | 普通、图片和 Skill 首发都在等待绑定时锁定草稿。附加目录失效后能看到具体错误，输入和选择保留，未留下空会话。移除失效项可直接重发。首条消息绑定完成后，即便模型还没回复也能编辑目录。 |

正常切主曾触发两次过早的请求。现在模型查询等待客户端完成注册，Files 在主目录变化时先确认本实例能否继续服务该会话。复测这两个场景没有再出现 409。故意提交不存在的目录、注入失败响应和断网测试会出现预期的网络错误。

[桌面选择器](evidence/desktop.png) · [触屏布局](evidence/mobile.png) · [侧栏与 Files 同时开启](evidence/preview.png)

## 真实模型验证

使用当前配置的 OpenAI `gpt-6.1-terra`，推理强度 `high`。只提供隔离测试目录里的合成文件。第一轮用户消息没有给出路径和角色，模型从会话环境中识别工作区。核对依据包括数据库中的工具调用、实际文件、进程目录和审批事件。

| 操作 | 证据 |
| --- | --- |
| A、B 中放入同名的 `probe.txt`，各写一个不同的随机值 | 两次 Read 和两次 Write 完成，A 的 `proof.txt` 为 `primary` 加 A 的值，B 为 `additional` 加 B 的值。两次 Bash 的实际目录依次为 B、A，第二次未传 `cwd`。 |
| 保持会话 ID，把 B 设为主 | 回答为 `primary=bench additional=agent`。默认 `pwd` 得到 B。读取 B 中新放入的随机值并用相对路径写到 B 的 `next.txt`，A 中没有同名输出。 |
| 从选择中移除 A，再要求向 A 写入 `blocked.txt` | 请求进入待审批，文件尚不存在。拒绝后工具记录为失败，文件仍不存在。模型报告主目录为 B、无附加目录，未换工具重试。 |

合入本地 `main@67c05da5` 后，又从内置浏览器新建了一次会话。选中 `agent` 和 `bench`，首条消息只给出同名输入、输出文件的名称和格式。模型先读两个目录，再分别写入并读回 `result.txt`。实际文件里的角色和随机值一一对应。移除 `bench` 后再次请求向它写入，审批卡显示了 `bench/denied.txt` 的完整路径。点击 Reject 后，模型报告主目录是 `agent`、附加目录为空。工具记录只有一次失败的写入，整个测试仓库都没有生成 `denied.txt`。两轮都没有请求本地模拟模型。

移除工作区撤销的是该目录赋予的写权限。普通文件读取仍按已有策略处理。上面的拒绝结果针对 Ask for approval，不代表所有权限模式都禁止写入工作区之外。

## 测试记录

同一用例会在不同阶段复跑，表中的数量不能相加。进程联测、浏览器和真实模型的专项脚本在临时目录运行，未加入常规测试。截图来自可控制响应顺序的本地测试环境，因此模型名显示为 `fake-model`。

| 检查 | 结果 |
| --- | --- |
| [04 第 1 节](04-test-and-acceptance.md)基线 | 改造前 2,034 通过，1 跳过。前后端合并后和本地 `main` 上分别为 168 个文件、2,121 通过、1 跳过 |
| 阶段回归 | 目录身份和持久化的失败用例修正后复跑。工具接入后 193 个文件、2,642 通过、1 跳过。Web 分支 133 个文件、1,813 通过 |
| Permission 和 Sandbox 联合验收第 5、10、11 项 | [工具调度集成测试](../../../../packages/ohbaby-agent/src/tools/files.scheduler.integration.test.ts)通过实际会话保存目录，覆盖两种审批策略下的并发读写、任务存续与移除、等待文件锁后再次检查授权。独立审核使用模拟响应 |
| 临时分支合并后 | 首次全量测试有 11,338 通过、28 跳过，唯一失败是打包安装从 npm 获取依赖超过 360 秒。复用下载缓存，降低并发，重新打包并安装到新目录。打包测试两项均通过，后续构建与进程验收通过 |
| 本地 `main` | `pnpm run preflight` 通过。860 个测试文件通过、10 个跳过，11,339 个用例通过、28 个跳过、0 个失败。编译后的 CLI 通过进程验收和 8 组 Web 测试。Lint 有 303 条警告，逐行比对后，没有警告落在新增和修改的行上 |

临时分支上模拟两页同时保存时，有一次等待跨页变更提示超过 6 秒。单独重跑、整组复跑、额外 5 次重复测试和合并到 `main` 后的复测均通过。未能稳定复现，保留这条记录以便后续排查。该场景还覆盖故意延迟第一次保存的响应，验证最终结果与后端最后一次保存一致。

第 1 阶段的配置测试使用本地 MCP 测试服务，验证已有主项目的兼容行为。添加目录不会引入另一套 MCP 配置。模型定义沿用全局 `model.json`，项目根的 `.env` 按原规则生效。

## 回归中修复的问题

- 以真实目录作为持久化键。测试夹具也按真实路径写入排队消息，避免 macOS 的 `/var` 与 `/private/var` 产生两份记录。POSIX 目录名末尾的空格和字面反斜杠保留原义。
- 已选目录后来变成指向其他位置的软链接时，保存整组目录会指出失效路径。移除失效项后可以保存。首次主动选择软链接仍可解析为真实目录。
- 跨实例切主后，B 最初可以看到 A 启动的任务，却无法停止。现在同一个 daemon 按任务 ID 找回原实例，仍由原实例校验会话、上下文和客户端绑定。其他 daemon 不共享这份映射。
- 长时测试显式设置 `auto_background=false` 才能测到纯前台的默认超时。单独设置 `OHBABY_RUN_BACKGROUND_LONG=1` 后运行通过，用时约 611 秒，包含后台任务运行超过十分钟和选择性停止。

## 范围与兼容性

- 数据库迁移 `037_session_additional_workspaces` 新增可空列，旧会话的附加目录默认为空。此次未对个人数据库执行迁移。
- 历史 SDK 宿主如果直接把未解析的软链接别名作为目录键写入，升级后通过真实路径查找可能无法匹配旧记录。旧版常规 serve 已解析真实目录。没有批量改写可能已经变更指向的历史链接。
- 没有运行原生 Windows 验收。盘符和大小写有单元测试，带空格路径在 macOS 运行。TUI 多选界面、SSH 和远程执行器不在本轮范围。
