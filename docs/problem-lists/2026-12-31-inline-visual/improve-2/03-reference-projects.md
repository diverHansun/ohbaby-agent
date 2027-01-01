# 3. 参考项目

2027-01-01 对照本机 `code-cli/` 下的源码。以下路径相对各自仓库，提交号用于复查。首轮的[参考记录](../improve-1/03-reference-projects.md)侧重在消息流中运行脚本，本轮关注文件如何编辑、展示和交付。

## 3.1 文件、预览与下载

| 项目与版本 | 可以复查的位置 | 项目怎么做 | 对本轮的取舍 |
|---|---|---|---|
| ZCode `82a618d4` | `apps/zcode-cli/packages/visualize-plugin/skills/visualize/SKILL.md:24,42–54,65` | 在可写目录维护 HTML 片段，写完或改完都在最终回答引用文件。另存时才包装成独立页面 | 沿用先写后引用。ohbaby 保存完整 HTML，用已有 Markdown 文件链接，免去另一套引用语法 |
| ZCode | `packages/ui/src/gen-ui/components/GenUiMessageResponse.tsx:13–28` | 解析时传入消息是否完成，每次引用有会话、文件路径和位置 | 从最终回答取链接。右侧同一时刻展示一份文件，不为每个消息位置创建图实例 |
| ZCode | 同一 skill 下的 `scripts/render.py:74–137`、`scripts/vendor.py:14–56` | 根据已知脚本清单内嵌本地依赖，独立页把图放在沙箱 iframe 中 | 复用本项目的 Three.js 资源，不引入 Python 打包器、CDN 或第三方依赖清单 |
| frontend/pi-web `0e176b04` | `components/FileViewer.tsx:1560–1584,1631,2090–2095` | 在文件查看器里显示 HTML，使用 `srcDoc` 和 `sandbox="allow-scripts"` | 沿用文件查看器。ohbaby 只对会话 `visuals/` 下符合约定的 HTML 启动 Visual |
| frontend/pi-web | `components/ChatWindow.tsx:431–435` | 主会话旁边的右栏能承载长期展示的交互界面 | 用户继续交谈时保留图，沿用 Files 的现有标签和文件入口 |
| pi `e5f16d57a` | `apps/p2/plugins/artifacts/store.ts:58–72` | 分开保存页面状态和每版内容 | 说明保存源码、历史版本、交互状态是三项独立能力。本轮只维护当前会话文件 |

## 3.2 为什么这次采用文件

首轮主要解决“这条回答里能不能画图”。第二轮还要解决“在同一张图上继续改、看着图追问、下载后离线使用”。已有工具能局部改文件，Files 已经知道如何读取会话文件。沿用这两项能力，省去在历史消息里查找并重写整段代码的工作。

成本同样明确。写入沿用当前模式和审批规则，文件移走或删除后旧链接可能失效。会话导出只保留原有记录，不复制文件。需要独立留存时，由用户下载该图。

## 3.3 仍以 ohbaby 自己的实现为准

- [Files](../../../ohbaby-web/2026-11-27-dual-workspace-files/00-goal-duty.md) 管理不同根目录和文件代次。其他项目里的绝对路径不能当作本项目的文件读取权限。
- [现有隔离运行](../../../ohbaby-web/inline-visual/dfd-interface.md) 已经处理脚本循环、超时、消息来源和按需加载。把这些能力移到文件预览，删除与会话滚动、消息高度相关的代码。
- [会话导出](../../../../packages/ohbaby-agent/src/services/session-export/html/template.js) 和 Files 单图下载是两个入口。ZCode 的独立页做法只用于后者。
