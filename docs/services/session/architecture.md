# session 模块 architecture.md

本文档描述 `services/session` 模块在 SQLite 持久化方案下的内部结构。session 只管理会话元数据，不管理消息内容。

---

## 一、Architecture Overview（总体架构）

session 模块采用简单分层架构：`SessionManager` 负责业务语义，`SessionStore` 负责数据库读写，Project 模块负责项目识别。

```
CLI / Commands / lifecycle / agents
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│ SessionManager                                               │
│ - create / get / list / update / remove                      │
│ - 维护 title/status/messageCount/lastMessageAt 等元数据       │
│ - 发布 Session.Event.Created                                 │
└───────────────┬───────────────────────────────┬─────────────┘
                │                               │
                ▼                               ▼
        Project 模块                    SessionStore
        Project.fromDirectory()          getDatabase() + schema.session
                                                │
                                                ▼
                                      services/database
                                      session table
```

### 主要组件

| 组件 | 职责 |
|------|------|
| **SessionManager** | 对外 API 入口，实现会话生命周期和元数据更新 |
| **SessionStore** | 封装 `session` 表查询，不包含业务决策 |
| **idGenerator** | 生成 sessionId |
| **types.ts** | Session、CreateSessionOptions、ListOptions 等类型 |

---

## 二、Design Pattern & Rationale（设计模式与理由）

### 1. 分层架构

SessionManager 不直接拼 SQL，SessionStore 不决定业务状态迁移。这样可以独立测试“业务语义”和“数据库查询”。

### 2. Repository-like Store

SessionStore 是本模块内部的 repository-like 层。它可以使用 Drizzle 和 `schema.session` 构造查询，但不对外暴露数据库细节。

### 3. Project 模块外置

项目识别、git root 检测和 projectId 生成由 Project 模块负责。session 只消费 Project 返回的 `projectId/rootPath`，避免把项目管理逻辑重新塞回 session。

### 4. 不使用 Storage

session 元数据需要按项目、更新时间、状态查询，也需要和 message/part/run 等结构化数据保持一致，因此使用 `services/database`。`services/storage` 只用于文件对象，不作为 session 的依赖。

---

## 三、Module Structure & File Layout（模块结构）

```
src/services/session/
├── index.ts            # 模块入口，导出公共 API
├── manager.ts          # SessionManager
├── store.ts            # SessionStore，依赖 services/database
├── types.ts            # Session / CreateSessionOptions / ListOptions
├── id-generator.ts     # sessionId 生成
├── events.ts           # Session 事件定义
└── __tests__/
```

### 各文件职责

| 文件 | 定位 | 说明 |
|------|------|------|
| `manager.ts` | 核心逻辑 | 创建、更新、删除、统计维护、事件发布 |
| `store.ts` | 数据访问 | 读写 `schema.session`，封装 Drizzle 查询 |
| `types.ts` | 类型定义 | Session 领域类型和选项 |
| `id-generator.ts` | 工具函数 | 生成稳定唯一的 sessionId |

---

## 四、Architectural Constraints & Trade-offs（约束与权衡）

### 约束 1：SQLite vs JSON 文件

**当前选择**：SQLite `session` 表。

**理由**：recent sessions、project sessions、status filter、messageCount 更新都属于结构化查询。JSON 文件需要遍历目录，无法可靠支撑 daemon 并发和崩溃恢复。

### 约束 2：SessionStore 内部化

SessionStore 是内部实现，不作为公共 API 导出。调用方只依赖 SessionManager，避免外部绕过事件发布或业务校验直接改表。

### 约束 3：统计更新主动调用

message/lifecycle 在合适时机主动调用 `incrementStats()` 或等价方法更新 `message_count`、`last_message_at`。事件驱动可作为后续优化，但 MVP 用显式调用保持路径清晰。

---

## 五、扩展预留点

| 扩展功能 | 预留方式 |
|----------|----------|
| 会话分叉 | `parent_id` 字段 |
| 标签系统 | `data` JSON 列 |
| 会话归档 | `status` 字段 |
| 最近会话查询优化 | `updated_at` / `last_message_at` 索引 |

---

## 六、文档自检

- [x] SessionStore 已从 Storage 文件读写改为 database 表读写
- [x] Project 识别职责不再放在 session 内部
- [x] session 与 message 的职责边界清晰
- [x] 架构保持简单，没有引入额外服务层


### 首轮自动命名与人工标题保护（2026-09-29）

命名使用接受记录中的可选 `namingSource = { skillName, request }`；普通输入直接使用正文，skill 执行仍保留展开正文。辅助请求固定两条消息、`purpose=session-title`、200 tokens、5 秒超时，无执行 tools/history 或主执行显式 cache key，辅助用量不进入主 Run。脱敏先于限长；空结果、默认占位、失败以及 provider 以 `length` 结束的未完成结果保持临时标题；不重试辅助请求。

新建会话的接受记录另存短 `titleExpected`，记录接受时系统生成的临时标题。首次执行按零消息事实及这个比较值确认资格；当前提交未携带比较值时，从同一 scope/session 的原始接受记录读取，取消首条提交不会消耗命名资格，重启 retained 后手动发送仍可命名；人工标题不匹配则跳过。queued 编辑和 retained 改文清除旧 skill 素材，比较值保留以便用新正文更新临时标题。历史无此字段的记录沿用原回退，不批量补名。

SessionManager/SessionStore.update 的可选第三参数 `expectedTitle` 在存储写边界比较当前标题且要求 active；不匹配时返回现有会话。数据库使用已有写事务，内存 store 同步比较后修改，不新增全局锁。自动命名最终写回必须携带这个条件。

持久化 UI store 的 `upsertSession` 是投影兼容接口，不写回会话标题；临时标题和正式标题仅由 SessionManager 条件更新。消息追加、流式投影或临时标题 CAS 后拿到的旧 UiSession 不能覆盖其间的人工改名。临时更新后重新读取投影，使用当前权威名称发布与判断后续命名。

标题专用指令先识别用户要求完成的动作子句，以该子句的自然语言选择标题动作与描述的语言；此优先级高于代码、标识符、引号内例子、注释与 Skill/Request 标签。指令附三个不依赖具体业务的语言选择示例，并要求输出前检查动作语言一致。skill 的 Request 同时决定任务及语言；空 Request 才回退技能名。只清除包住完整标题的匹配引号，保留标题内部的引用词组。

### 会话 Fork

回答入口传入已结束主轮次的 run ID，菜单入口省略它，由服务端向前找到最近一条有正文的最终 AI 回答。在同一写事务中校验工作区和源会话状态、确定切点和编号标题、复制历史并记录来源。提交后发布会话创建和索引刷新事件，客户端可用返回的 ID 打开副本。两个会话共用工作目录，各自拥有审批规则、存储目录和后续对话。

### 会话 Rewind

`rewindSession({ sessionId, promptId, text? })` 从普通根会话的一条用户提问撤销到当前末尾。运行中会先取消已有排队、暂停活动 goal 并停止当前执行，独占会话后再清理受影响轮次的子代理和 shell。最近一次上下文压缩是可编辑历史的起点。

SQLite 在一次事务中给消息、prompt 和子代理调用写入同一个撤销时间。提交后的消息移除和 prompt 更新事件刷新当前视图，统计和工具缓存按可见历史重建。返回值带有提问原文。

编辑历史消息并重发时，Web 先等输入框里的模型和 Thinking 设置保存成功。从点击发送到重发结束或取消，当前会话暂时不能切换模型和 Thinking。保存失败时，编辑框保留修改稿并显示错误，原对话和文件保持不变。切回会话时，如果上次的选择还在保存，Web 会保留草稿并提示用户稍后重新发送。后端在停止任务和撤销历史前检查当前会话的模型，用同一份会话设置提交修改稿，保留原消息的图片。原轮次是否生成过内容不影响模型选择。若撤销已完成，但新提问提交失败，后端会在撤销结果中附上 `sendError`。

同一后端按会话安排撤销与提问的顺序。开始撤销时已入队的提问随旧轮次取消，之后收到的新提问等撤销完成再执行，有修改稿时先执行修改稿。独立后端正在执行同一会话时返回 `SESSION_RUNNING`。手动压缩和撤销共用 SQLite 的会话占用记录，避免在另一端修改历史期间提交摘要。
