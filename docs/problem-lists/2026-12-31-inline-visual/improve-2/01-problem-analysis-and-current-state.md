# 1. 问题与当前实现

分析基线为 `main@374aaae7`（2027-01-01）。本页记录已核对的行为，[02](02-optimization-plan-and-change-scope.md) 写计划改动。下文的 Web 路径以 `apps/ohbaby-web/src/ui/` 为起点。

## 1.1 一张图改两次，今天会发生什么

用户先要一张弹簧斜坡图，第二轮想加能量曲线。现在主代理要重新输出整段 HTML，用户滚动会话才能对照两张图。首轮 [T9](../improve-1/04-test-and-acceptance.md#t8-运行与-t9-修改) 证明追问能成功，但模型需要看得到原文，图也没有可供 Edit 使用的文件路径。

第二轮让模型始终维护同一份会话文件。左侧保留讲解和链接，右侧展示可操作的最新文件。只改一个系数时，可以只改一行。用户下载单张图时才拿到带依赖的成品。

## 1.2 会话与 Files 已有的能力

| 位置 | 当前行为 | 对第二轮的影响 |
|---|---|---|
| [主代理提示词](../../../../packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md#L46) | 文件链接使用绝对路径，环境提醒给出 session scratch。`## Visuals` 仍要求 `visual` 或 `visual three` 围栏 | 改绘图提示词即可沿用 Write、Read、Edit 和文件链接 |
| [回合投影](../../../../apps/ohbaby-web/src/ui/conversation/run-process.ts#L33) | `projectRunProcesses` 识别最终答案，过滤流式消息、工具步骤和隐藏工具。中断也可能有 `answerId` | 要一起检查回合结果和最终答案。不能只看回答有无链接 |
| [消息发布顺序](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L379) | 先发布结束的 `run.updated`，再完成助手消息 | 在结束事件回调中扫描一次可能漏掉链接。应观察合并后的状态 |
| [Markdown 文件链接](../../../../apps/ohbaby-web/src/ui/shared/markdown-renderer.ts#L192) | Markdown 链接和行内代码都能产生文件入口 | 自动预览只认正文中的文件链接，排除代码示例、图片和工具输出 |
| [路径解析](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-ref-target.ts#L312) | 相对路径随工作区改变。绝对路径匹配最深的根，同深度优先工作区 | 不能靠文件名或路径中含 `visuals` 就运行。需明确匹配当前会话根 |
| [Files API](../../../../apps/ohbaby-web/src/api/daemon/session-files.ts#L77) | `scope` 给出根目录和 `fileGeneration`，`read` 按根及相对路径读取。该代次表示文件作用域 | 同一份文件可以在相同代次内被编辑多次。打开时需读新内容 |
| [文件变更](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts#L943) | 本地目录事件会重读目录下已保留的预览。远程无此监听，隐藏时暂停读取 | 目录事件可能来自邻近文件或中间草稿。只用来刷新，不能触发自动展开 |
| [Files 预览](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx#L413) | Markdown 启用 Mermaid 和公式，其他文本进 CodeView。行号链接优先定位源码 | 只新增文件预览分支。不要全局打开 Markdown 的脚本能力 |
| [侧栏控制](../../../../apps/ohbaby-web/src/ui/side-panel/use-side-panel.ts#L268) | `revealPage` 立即打开并选中 Files。关闭时 [AppController](../../../../apps/ohbaby-web/src/ui/shell/AppController.tsx#L943) 不挂载侧栏，打开后只渲染当前页 | 不能先调用 `openFile` 再等图加载。准备和展示要保持同一 iframe |

## 1.3 远端和未绑定项目的会话

SSH 正式会话已支持远端 Session files。[v0.1.26 发布说明](../../../releases/v0.1.26.md#L59)和[树莓派、Windows 的验收记录](../../../plans/2026-12-24-ssh-sidebar-files-terminal.md#L324)都确认过这项能力。模型和 Files 使用[同一份远端目录](../../../../packages/ohbaby-agent/src/execution/remote/scratch.ts#L11)，由执行器提供的 ohbabyHome 和主会话 ID 确定。[草稿](../../../../apps/ohbaby-web/src/ui/side-panel/files/RootPicker.tsx#L53)还没有会话目录入口。连接未就绪或执行器没有提供有效目录时，[模型看到的路径](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L172)为 `unavailable`。

2027-01-01 用匹配的 `ohbaby-exec 0.1.27` 在本机复跑[执行器测试](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L2254)，确认工具写入后 Files 可读，其他会话相互隔离。该测试使用本机进程模拟远端，真实 SSH 下的 Visual 创建、修改和展示仍需按 C8 验收。

- 本地有项目时，scratch 和项目分开。没有项目时，scratch 可能也是运行目录。主代理按环境提供的路径写入，Files 始终用 `root=session` 读取 Visual。草稿尚无正式会话时不能假定目录已存在。
- [远程文件根](../../../../packages/ohbaby-server/src/files/remote-browser.ts#L33) 只查看已有连接。[空闲连接回收](../../../../packages/ohbaby-agent/src/execution/ssh/connections.ts#L9)后，scope 请求即使成功也可能返回空根。[列出会话目录](../../../../packages/ohbaby-server/src/files/remote-browser.ts#L126)能连接执行端并返回真实的 rootPath。[服务端文件路由](../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts#L460) 允许按远端根读取预览，拒绝远程通用下载、主机绝对路径和目录监听。
- [AppController](../../../../apps/ohbaby-web/src/ui/shell/AppController.tsx#L739) 未向远端会话提供通用文件入口，[openFile](../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts#L317) 也会跳过远程。[FilesStore](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts#L173) 在隐藏时可能没有加载 scope。只改 FileViewer 不能实现远程自动预览。

## 1.4 能搬走的部分和要拆掉的部分

| 当前实现 | 去向 |
|---|---|
| `shared/visual-document.ts` 把片段拼入自带的 body，收到 load 就发 ready | 改成处理完整 HTML。保留隔离策略与默认排版，补首帧检查，不再测量消息高度 |
| `shared/visual-loops.ts` 使用 parse5、Acorn 插入循环检查。现有运行时每 16 次抽查，阈值 250 ms | 保留对模型脚本的检查。不要改写磁盘源码或 Three.js 库 |
| `shared/interactive-visual.ts` 限制 50,000 字符、启动 5 秒、消息高度 720px、离屏 3D 实例数，依赖 IntersectionObserver | 保留启动失败处理，移除与消息滚动和占位有关的逻辑。文件大小边界见 02 |
| [Three.js 打包](../../../../apps/ohbaby-web/vite.config.ts#L39) 与 `shared/visual-three.ts` | 按需取得带许可声明的全局 THREE 脚本。下载和预览共用 |
| [Mermaid](../../../../apps/ohbaby-web/src/ui/shared/markdown-mermaid.ts#L32) | 复用 `renderDiagram` 的类型检测、主题、20,000 字符限制和 SVG 清洗。文件预览不需要复制 Markdown 围栏 |
| [TUI](../../../../packages/ohbaby-cli/src/tui/render/markdown.ts#L89) 和 [HTML 导出](../../../../packages/ohbaby-agent/src/services/session-export/html/template.js#L102) | TUI 的内联图提示将失效。导出仍可折叠显示历史块源码，新消息不再产生这类块 |

## 1.5 本轮要补的证据

首轮验证过内联运行、常用浏览器、物理题和窄屏问题。第二轮的 [Chrome 手查与独立 HTML 实验](00-discussion.md) 还没有覆盖从模型写文件到 Files 自动打开、后续 Edit 刷新和下载的完整路径。验收时要确认首屏成功后才展开，展示时脚本没有重启，远端和本地不会读错文件。

[首轮模块文档](../../../ohbaby-web/inline-visual/goals-duty.md) 仍描述现行产品。开发阶段应随功能迁移更新它及 [Files 设计](../../../ohbaby-web/2026-11-27-dual-workspace-files/00-goal-duty.md)，保留首轮验收记录。
