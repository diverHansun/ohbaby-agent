# App 升级

本议题于 2026-12-23 开启。以 v0.1.25 的桌面实现为开发基线，规划应用内升级、共享后台和 CLI 版本配合。

**v0.1.26** 是面向用户的首个发行基线。App 可独立使用，不安装 `ohbaby` CLI，不修改用户的 PATH。首次启动不弹升级提示，About 默认只显示 App 版本，确认 CLI 版本不同时才补充提示。首次应用内升级按 v0.1.26 到 v0.1.27 验证。

CLI 和 Web 的升级已由 [CLI 升级](../2026-11-16-cli-upgrade/README.md)议题完成，命令是 `ohbaby update`。

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | 2026-12-23 | 首轮 | 三个平台的应用内升级、App 升级时同步已安装的 CLI、启动恢复、Web 与 App 共用后台、发布流程 | 本地已实施，发行前验收待补齐 |
| [improve-2](improve-2/00-discussion.md) | 2026-12-28 | Windows 下载后约 11 分钟才可用 | 三端安装提速、独立 CLI 的同步范围与共享服务的切换顺序 | [四阶段本地验证记录](improve-2/05-implementation-and-acceptance.md)，正式发行前仍需实装验收 |

第二轮 Q1 已确认。App 只协调官方脚本安装的 CLI，对 npm 全局安装的 CLI 只提示。CLI 不反向升级 App。

第二轮 Q2 已确认。CI 统一构建，CLI 按平台独立压缩，官方脚本版按需从 GitHub Releases 下载。桌面安装包不额外携带独立 CLI 压缩包。

第二轮 Q3 已确认。正常情况一键升级。CLI 没准备好时不停服，复用原窗口简短提示。等待或失败后由用户重启，启动恢复时只更新 App。

第二轮 Q4 已确认。先装 App，目标 App 首启时尝试切换 CLI 一次，再启动共享服务。各端分别恢复，不自动回滚程序或数据库。

## 第二轮文档地图

| 文档 | 内容 |
|---|---|
| [00 决策记录](improve-2/00-discussion.md) | Q1～Q4、切换顺序和失败恢复 |
| [02 实施方案](improve-2/02-optimization-plan-and-change-scope.md) | 整体自检、交叉审查、改动范围和发布顺序 |
| [04 测试与验收](improve-2/04-test-and-acceptance.md) | 真机数据、自动化用例、连续升级和发布条件 |
| [05 实施与验证记录](improve-2/05-implementation-and-acceptance.md) | 各阶段已执行的验证与限制 |

第二轮覆盖第一轮的 CLI 同步方式、后端打包及相应发布顺序。停服和清理检查继续生效。

## 第一轮文档地图

| 文档 | 内容 |
|---|---|
| [00 讨论与已确认要点](improve-1/00-discussion.md) | 已确认的决定和边界 |
| [01 现状与问题分析](improve-1/01-problem-analysis-and-current-state.md) | 问题 P1–P7、代码依据、签名实测 |
| [02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 流程、设计决策、4 个 Stage、风险 |
| [03 参考项目](improve-1/03-reference-projects.md) | deepseek-harness、kimi-code、ZCode、opencode 的做法与取舍 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 自动化测试、真机验收、发布门 |
| [05 实施与验收](improve-1/05-implementation-and-acceptance.md) | 本地验证结果、已知边界和发布前待办 |

## 与其他议题的关系

| 议题 | 关系 |
|---|---|
| [App 打包](../2026-11-21-app-packaging/README.md) | 沿用其中的 electron-updater、GitHub Releases、先提示后下载。第 2.4、4、5 节中关于更新提示方式、macOS 签名和 Linux 更新的结论，以本议题为准 |
| [App 端前置：多客户端与版本](../2026-11-21-app-multi-client/README.md) | App 和 Web 共用后台。升级时必须等服务空闲，日常退出和停服按本轮讨论记录处理 |
| [CLI 升级](../2026-11-16-cli-upgrade/README.md) | 第一轮 App 调用 `ohbaby update` 同步 CLI。第二轮按 Q1、Q2 收窄同步范围并改用预构建包 |

## 第一轮实施契约

- 02 是实施依据，04 是验收依据。05 记录实际验证范围。
- `codex/desktop-v0.1.25` 已快进合并到 `main` 并推送。App 升级以 `v0.1.25`（`5214d2b2`）为基线。
