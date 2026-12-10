# 4. 测试与验收标准

---

## 4.1 测试范围

| 类型 | 覆盖 |
| :--- | :--- |
| 单元测试 | `SubagentModelRow` 的显示规则与保存内容 |
| 集成测试 | 设置页整体（`SettingsDialog.integration.test.tsx`）；保存后的子代理实际请求 |
| 浏览器走查（内置浏览器） | 子代理行的各种状态与窄屏布局 |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T1 | 选「Follow chat」 | 单元 + 浏览器 | 只有模型下拉，没有开关和强度 |
| T2 | 选一个能关闭的 effort 模型，未单独设置 | 单元 | 开关和强度显示模型条目的值；强度下拉选中「Model default (X)」；没有 "Off" 选项 |
| T3 | 在 T2 的基础上关掉开关 | 单元 + 集成 | 保存 `{ enabled: false, effort: X }`；强度行隐藏；子代理请求按关闭发送 |
| T4 | 在 T3 的基础上重新打开 | 单元 | 保存 `{ enabled: true, effort: X }`，强度显示 X |
| T5 | 模型条目是关闭的（哪怕存有 `effort: "high"`），子代理打开开关后再选第一项默认 | 单元 + 浏览器 | 第一项文案明确显示 `Model default (Off)`（而非 `Model default (high)`）；选中后清除子代理的 `reasoning`，开关跟随模型条目变回关闭，强度行隐藏 |
| T12 | 子代理（或所选模型条目）曾保存 `{ enabled: false, effort: "stale" }`（`stale` 已不在当前 `efforts`），拨动子代理开关为开启 | 单元 | 保存时自动过滤掉失效的 `stale`，不被后端 `VALIDATION_FAILED` 拒绝 |
| T6 | 选具体档位 `high` | 单元 + 集成 | 保存 `{ enabled: true, effort: "high" }`；子代理请求带 `high` |
| T7 | 一直思考的模型 / 能关闭的 binary 模型 / 不能关闭的 binary 模型 / 不支持思考的模型 / 能力未识别 | 单元 | 分别是：只有强度；只有开关，拨动时只保存 `{ enabled }`；什么都不显示；什么都不显示；与主模型设置页的未识别状态一致 |
| T8 | 已保存的旧数据 `{ enabled: false }`、`{ enabled: true, effort: "high" }`，以及 `{ enabled: false }` 再打开开关 | 单元 | 分别显示开关关闭；开关打开、强度 `high`；打开后保存 `{ enabled: true, effort: 能力默认强度 }`，强度下拉显示该档位 |
| T9 | 换模型 | 单元 | 子代理设置重置为跟随新模型条目 |
| T10 | 窄屏（手机宽度） | 浏览器 | 三个控件按 D6 换行，不溢出 |
| T11 | 保存失败（如 `VALIDATION_FAILED`、`MODEL_CONFIG_INCOMPLETE`） | 单元 | 沿用现有的报错与 Needs setup 处理 |
| T12 | 保存过 `{ enabled: false, effort: "xhigh" }`，模型重新探测后档位里没有 `xhigh`，再打开开关 | 单元 | 保存 `{ enabled: true, effort: 能力默认强度 }`，不被拒绝 |
| T13 | binary 模型或开关关闭时，子代理有自己的设置 | 单元 + 浏览器 | 显示「Use model default」；点击后清除子代理的 `reasoning`，界面回到跟随模型条目 |
| T14 | 模型不能关闭，但模型条目残留 `enabled: false` | 单元 | 显示开关；打开后保存成功，开关不可再关 |

---

## 4.3 回归清单

- 主模型设置页的开关与强度行为不变。
- 「Needs setup」入口照常工作。
- 删除临时的带 "Off" 函数后，代码里没有其他调用方。

---

## 4.4 验收标准

| 项 | 标准 | 如何验证 |
| :--- | :--- | :--- |
| 测试 | T1–T9、T11–T14 有单测或集成测试，全部通过 | `pnpm test:unit`、`pnpm test:integration` |
| 类型与格式 | 类型检查、lint、格式检查通过 | `pnpm typecheck`、`pnpm lint`、`pnpm format:check` |
| 浏览器走查 | T1–T3、T5、T10、T13 截图 | 内置浏览器 |

---

## 4.5 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
| :--- | :--- | :--- |
| 拨开关只存 `enabled`，实际请求的强度与界面不一致 | D3 要求保存完整的一份；T3、T4 断言保存内容 | 无 |
| 界面显示的「跟随值」与后端实际用的值来源不同 | D2 与「Model default (X)」同一来源；T2 | 模型重新探测期间可能短暂不一致 |
| 共享组件在主设置页改动时影响子代理行 | 两处共用同一显示规则函数，测试分别覆盖 | 无 |
