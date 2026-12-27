# 桌面端右栏浏览器调研

2026-12-21 · Windows 先跑通，之后在 Mac 复测。本文补充 [App 打包讨论](00-discussion.md)，自动化部分为后续建议。

**第一阶段由用户手动浏览。** 复用 Web 右栏的标签和工具栏，由 Electron 主进程为每个浏览标签维护一个 `WebContentsView`。暂不安装 Browser Use 或 Cua Driver，不向模型提供网页内容、截图、控制工具或调试端口。

## 三个桌面项目各借鉴什么

DeepSeek Harness 和 ZCode 的实现已对照本地源码与对应的 GitHub 提交。Kimi Code 的桌面实现参考下表链接中的 GitHub 提交。

| 项目与证据 | 实际做法 | ohbaby 取舍 |
| --- | --- | --- |
| DeepSeek Harness · [右栏说明](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/packages/client/ui-sidebar-browser/README.md) · [主进程页面管理](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/apps/desktop/src/browser-guests.ts#L15-L58) | 每个网页占一个右栏标签，切换时保留页面，模型默认看不到网页。桌面用 `<webview>`，按工作目录划分进程内存储，主进程核对所属窗口。 | 借鉴标签行为与权限分离。登录态是否跨重启保存单独决定，不能靠隐藏标签实现。 |
| Kimi Code · [页面与遮挡](https://github.com/MoonshotAI/kimi-code/blob/0c29704ef811db5cbcec8e819f0b50a541a902f3/apps/desktop/src/main/browser/browser-view.ts#L507-L646) · [人工接管](https://github.com/MoonshotAI/kimi-code/blob/0c29704ef811db5cbcec8e819f0b50a541a902f3/apps/desktop/src/main/browser/browser-control.ts#L134-L180) | 独立维护网页视图、边界与遮挡状态。用户接管和撤销控制权由独立模块处理。 | 优先借鉴它的视图管理。切到终端、收起右栏或弹出对话框时，页面保留且不遮住应用。以后由独立模块管理授权。 |
| ZCode · [控制接口](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts#L16-L80) · [标签绑定检查](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/main/browserView/browserGuestManager.ts#L616-L758) | 控制接口可区分应用内页面、浏览器扩展和 CDP。绑定时检查窗口、工作区、会话和实例版本，拒绝已关闭标签的迟到请求。 | 先保留稳定标签 ID。将来即使换控制库，现有工具栏和标签生命周期也能沿用。 |

[Electron 嵌入指南](https://www.electronjs.org/docs/latest/tutorial/web-embeds) 不推荐新项目依赖 `<webview>`。选用 `WebContentsView` 的代价是需要主进程和网页界面同步尺寸、可见性与焦点。Windows 上应覆盖不同显示缩放比例、拖动分隔条、最大化和菜单遮挡。

## Browser Use 和 CUA 的适用范围

- **Browser Use** 的 [浏览器连接方式](https://docs.browser-use.com/open-source/browsers) 包括本地浏览器、云端浏览器和已有的 Chrome DevTools Protocol（CDP）端点。其 [Agent](https://docs.browser-use.com/open-source/agent) 自带模型循环和 Python 执行环境。ohbaby 已有任务循环。直接引入整套 Agent 会增加运行时、会话寿命和操作审批的协调工作。官方的 CDP 接入说明也没有证明它能只访问用户选定的那一个 Electron 标签。
- **Cua Driver** 的 [窗口控制机制](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works) 结合系统辅助功能、截图与输入，[网页控制](https://cua.ai/docs/cua-driver/guides/browsers) 也支持通过 CDP 定位 Chromium 或 Electron 页面。值得借鉴的是动作前核对目标，动作后重新观察结果。若以后要处理原生文件选择器或跨应用操作，再评估这类系统级权限。一个 Electron 窗口包含多个视图时，能否稳定选中授权的那个视图仍须实测。

## 接口与下一步验证

1. **手动浏览。** [桌面桥](../../../../apps/ohbaby-web/src/ohbaby-desktop.d.ts) 的 `syncTabs` 对齐存活标签，`show` 和 `hide` 控制显示，`capture` 在菜单或弹窗打开时提供一张静止画面垫在原位，`navigate` 和 `action` 处理用户导航，`onState` 回传状态。仅可信应用界面可调用。外站与应用分开存储，允许用户访问开发预览地址，禁止访问 ohbaby 自身服务或读取[首页注入的令牌](../../../../packages/ohbaby-server/src/app/static-assets.ts)。参见 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)。
2. **只读辅助。** 用户明确选定标签并授权后，优先试验主进程通过 [单页调试接口](https://www.electronjs.org/docs/latest/api/debugger) 提取可访问性信息或截图。用同一组页面对照 Browser Use 的结果。比较目标标签隔离、页面识别准确率、打包负担与退出清理，任何方案都不得接触应用主页面或未授权标签。
3. **可接管操作。** 在现有 Agent 的权限流程中加入按会话、标签和页面版本约束的操作。关闭标签、页面变化或用户接管后，旧指令应失效。先验证两个同网址标签不会误操作、用户能即时中止、操作后能读回结果，再决定是否引入外部驱动。第三方控制库尚未做兼容性实测。
