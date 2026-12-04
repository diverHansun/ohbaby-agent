# 01 阶段讨论 · 设置属于哪场对话

用户在「解释二分查找」会话中看到输入框写着 Ask for approval，而 Status 写着 auto · full-access，随后明确要求：

> 各会话的permission各会话各自管，不要会话A的permission被应用到会话B

用户进一步确认，模式和权限都按会话保存。例子是同样在一个工作区，A 可以是 Plan、Full access，B 可以是 Auto、Ask for approval。两个窗口打开同一个 A，应当看到同一个设置。

本阶段先让前后端认准会话。第二阶段按用户要求拆开模式和权限，保留 Shift+Tab 切工作模式，权限只在卡片中选择。两阶段的改动面按模块说明。
