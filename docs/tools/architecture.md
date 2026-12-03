# tools 模块 architecture.md

本文档描述 `tools` 模块的内部架构与设计模式。所有设计基于 `goals-duty.md` 中定义的职责。

---

## 一、Architecture Overview（架构概览）

### 模块定位

tools 模块是 ohbaby-agent 的工具实现层，提供纯净的工具函数，不包含业务逻辑。每个工具是一个独立的执行单元，接收参数并返回结果。

### 模块结构

```
tools/
├── index.ts              # 导出内置工具集合
├── builtin.ts            # 内置工具组合入口 createBuiltinTools()
├── utils/                # 工具共享的工具函数
│   ├── context.ts       # 执行上下文路径解析
│   ├── files.ts         # 遍历、glob、基础文件辅助
│   ├── output.ts        # 输出格式化工具
│   ├── params.ts        # 参数读取与错误
│   └── text-files.ts    # UTF-8/BOM、write mtime 校验、二进制检测、原子写入
│
├── read.ts              # 文件读取
├── write.ts             # 文件写入
├── edit.ts              # 文件编辑
├── glob.ts              # 文件搜索
├── grep.ts              # 内容搜索
├── list.ts              # 目录列表
├── bash.ts              # 命令执行
├── task.ts              # ShellJob list/output/stop
├── subagent.ts          # agent 子代理管理入口
├── todo.ts              # 待办事项
└── web.ts               # web_search / web_fetch（→ search-providers）
```

`web_search` / `web_fetch` 是 `tools` 入口，后端走 `services/search-providers/`；模块文档参见 `docs/tools/search-providers/`，源码挂在 `src/services/search-providers/`。

ShellJob（bash 启动的前台、后台任务）也不放在 `tools/` 里，源码在与 `tools/` 平级的 `src/shell-jobs/`。`bash.ts` 和 `task.ts` 只是它的工具入口，adapters 和 services 也直接使用它：

```
shell-jobs/
├── registry.ts          # ShellJobRegistry：运行中的任务、等待、停止、归属检查和清理责任
├── store.ts             # ShellJobStore 接口，数据库实现与内存实现
├── query.ts             # 任务状态、查询条件和分页
├── reader.ts            # ShellJobReader：只读的任务摘要、输出和游标
├── recovery.ts          # ShellJobRecovery：重启后把遗留任务标为 lost，并做有界清理
├── notice.ts            # 状态行和结束通知的渲染
└── fixtures/            # 测试用的任务记录和并发预留脚本
```

### v1 文件工具拆分边界

本轮文件工具按 `read.ts`、`write.ts`、`edit.ts`、`list.ts`、`glob.ts`、`grep.ts` 独立实现，由 `builtin.ts` 直接组合注册，不再保留旧的文件工具聚合转发层。共享文本文件内核集中在 `utils/text-files.ts`，统一处理 UTF-8 BOM、CRLF/LF metadata、前 4KB sample + 扩展名二进制检测、write 覆盖时的 mtime 校验、同目录临时文件 + rename 的原子写入。

`edit` 不维护 read-before-edit 会话状态，也不强制 `expected_mtime_ms`。编辑安全以当前文件内容为真相：工具执行时重新读取文件，要求 `old_string` 在当前内容中唯一匹配；精确匹配失败时只启用有限的空白/缩进 fuzzy 匹配。`write` 作为整文件覆盖工具仍保留 `expected_mtime_ms`，防止旧内容覆盖外部修改。`edit` 与 `write` 都在文件级锁内完成“读取/校验/写入”，避免同一文件并发修改交错。

---

## 二、Tool Definition Pattern（工具定义模式）

### 2.1 统一的工具定义

每个工具遵循相同的定义模式：

```typescript
// 工具定义结构
const ReadTool = Tool.define({
  name: 'read',
  description: '读取文件内容...',
  parametersJsonSchema: {
    type: 'object',
    required: ['file_path'],
    properties: {
      file_path: { type: 'string' },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1 },
    },
  },
  execute: async (params, context) => {
    // 执行逻辑
    return { output, metadata }
  }
})
```

### 2.2 工具组成要素

| 要素 | 说明 | 用途 |
|------|------|------|
| name | 工具唯一标识 | ToolScheduler 查找工具 |
| description | 工具功能描述 | LLM 理解工具用途 |
| parametersJsonSchema | JSON Schema | 参数声明、LLM 生成参数 |
| execute | 执行函数 | 实际执行逻辑 |

---

## 三、Core Components（核心组件）

### 3.1 工具类型定义（types.ts）

定义工具相关的核心类型：

- `Tool`: 工具接口定义
- `ToolExecutionContext`: 执行上下文
- `ToolExecutionResult`: 返回值格式（`output + metadata`）
- `Tool`: 内置工具接口定义

### 3.2 共享工具函数（utils/）

**file.ts**：文件处理
- 路径解析和验证
- 文件类型检测
- 编码处理

**output.ts**：输出处理
- 行号添加
- 输出截断
- 截断提示生成

**text-files.ts**：文本文件处理
- UTF-8 BOM 读取/写回处理
- 扩展名 + 前 4KB sample 二进制检测
- write 覆盖时的 mtime 乐观校验
- 同目录临时文件 + rename 原子写入

---

## 四、Tool Implementations（工具实现）

### 4.1 文件操作工具

#### read（文件读取）

```
输入: file_path, offset?, limit?
输出: 文件内容（带行号）
限制: 默认 2000 行，最大 20000 行；文本文件最大 1MB
metadata: mtimeMs, sizeBytes, encoding, lineEnding, hasMore, nextOffset
特殊: UTF-8 BOM 读取时去除；二进制文件拒绝读取
```

#### write（文件写入）

```
输入: file_path, content, expected_mtime_ms?, dry_run?
输出: 写入确认、诊断信息
特殊: 新文件不需要 expected_mtime_ms；覆盖既有文件必须匹配 mtime
预览: dry_run 返回 Unified Diff，不写入文件也不创建目录
安全: 同目录临时文件 + rename 原子写入，失败时清理临时文件；支持工作区内绝对路径
```

#### edit（文件编辑）

```
输入: file_path, old_string, new_string, replace_all?, dry_run?, expected_mtime_ms?（兼容旧调用，edit 不使用）
输出: diff 信息、诊断信息
特殊: 每次执行时读取当前文件；old_string 必须唯一匹配，精确匹配失败时允许有限空白/缩进 fuzzy；空白 fuzzy 会把候选片段内连续空格、Tab、换行按单空格比较，空白敏感编辑必须提供更多上下文；replace_all 只替换精确匹配；保留既有 CRLF/LF 风格与 UTF-8 BOM
预览: dry_run 返回 Unified Diff，不写入文件
```

### 4.2 搜索工具

#### glob（文件搜索）

```
输入: pattern, path?
输出: 匹配的文件列表
限制: 100 个文件
排序: 按目录遍历的稳定字母序
```

#### grep（内容搜索）

```
输入: pattern, path?, include?
输出: 匹配结果（文件:行号:内容）
限制: 100 个匹配
特殊: 跳过超大文件和二进制文件
```

#### list（目录列表）

```
输入: path?, ignore?
输出: 树形目录结构
限制: 100 个文件
默认忽略: node_modules, .git, dist 等
```

### 4.3 命令执行工具

#### bash（Shell 命令）

```
输入: command, description?, timeout?, run_in_background?, wait_ms?, auto_background?
输出: `output` + 工具专属 metadata；后台返回 `jobId/status/truncated`
限制: 有界输出；默认前台等待120秒后自动后台，硬超时与等待分离；纯前台默认120秒/最大600秒；自动或显式后台默认不限时/显式最大24小时
特殊: 跨平台 Shell 选择、ShellJobRegistry 资源责任、ShellJobStore 权威持久事实、进程树终止
```

**bash 工具执行流程**：

```
1. 命令解析（调用 utils/command-parser）
   ├── getCommandRoots(command) 提取命令头部
   └── detectPaths(command) 检测路径参数
   |
   v
2. 权限检查 ─────────────────────────────────────┐
   ├── 检查 external_directory（调用 utils/paths.contains）│
   ├── 检查是否为关键操作（调用 Policy.isCritical）   │
   └── 匹配 Agent 配置的 bash 权限模式                 │
   |                                                  │
   v                                                  │
3. ToolScheduler 统一执行 Permission.ask()         │ [bash 命令级 preflight 在此链路内]
   |                                                  │
   v                                                  │
4. Shell.acceptable() 获取 shell 路径                 │
   |                                                  │
   v                                                  │
5. 提交持久占位与配额检查，再执行命令（spawn）                                   │
   |                                                  │
   v                                                  │
6. Registry 在 timeout/取消时调用 Shell.killTree() 清理进程 │
   |                                                  │
   v                                                  │
7. 返回输出和状态；终态带 exitCode/signal               │
───────────────────────────────────────────────────────┘
```

**权限检查细节**：

| 检查步骤 | 输入 | 输出 | 调用接口 |
|----------|------|------|----------|
| 解析命令 | `command` 字符串 | 命令头部 + 路径参数 | `utils/command-parser.getCommandRoots()` + `detectPaths()` |
| external_directory | 路径参数列表 | 是否访问项目外目录 | `utils/paths.contains(projectRoot, path)` |
| 关键操作 | 命令头部 | 是否为关键操作 | `Policy.isCritical(command, agentConfig)` |
| 权限模式匹配 | 命令 + Agent 配置 | `allow` / `deny` / `ask` | `utils/command-parser.matchesPattern()` |

**与 ToolScheduler 的分工**：

| 职责 | 负责方 | 说明 |
|------|--------|------|
| 工具级权限检查 | ToolScheduler | 检查 bash 工具是否被禁用 |
| 命令级权限检查 | ToolScheduler + bash preflight | spawn 前完成命令级检查 |
| 调用 Permission.ask() | ToolScheduler | bash 与其他工具共用调度器权限链 |
| 执行命令 | bash 工具 | 权限通过后执行 |

### 4.4 ShellJob 与子代理管理工具

`task(list/output/stop)` 是 ShellJobRegistry 的薄适配：验证动作字段和可信 owner 后查询、等待或停止，统一返回正文与 metadata，不直接启动进程、写数据库或发送信号。Bash 仍是唯一启动入口，ShellJobStore 与 Registry 保持原有事实及回收责任。

task 的 list/output 为 readonly，stop 为 subagent-control；可信内置实例使用 control admission，不占普通执行槽。output 的等待由工具自身限时，取消等待不取消任务；stopResult 与任务 status/cleanup 分开报告。旧名称仅保留迁移诊断、历史读取和显式 deny 兼容，不执行别名。详见 [task 架构](2026-11-13-background-tasks/improve-3/design/architecture.md)。

`agent(spawn/send/list/monitor/stop/close)` 通过 `SessionSubagentHost` 管理独立子代理实例与执行。子代理禁用 agent 以防递归，但保留 task 管理自己的 ShellJob；task 不接受子代理 ID。具体契约见 [agents 接口](../agents/dfd-interface.md)。

### 4.5 网络工具

#### web_search（语义 Web 搜索）

```
输入: query, num_results?, time_range?, include_domains?, exclude_domains?
输出: 归一化的搜索结果列表（Markdown）
后端: services/search-providers（当前激活 Tavily）
特殊: 厂商无关；切换 provider 不需要改工具代码
```

**执行流程**：

```
1. 参数验证（Zod）
   |
   v
2. 通过 search-providers/registry 获取已激活的 SearchProvider
   |
   v
3. provider.search(query, options) → SearchResult[]
   |
   v
4. 把 SearchResult[] 渲染为 Markdown
   |
   v
5. 返回 ToolOutput
```

#### web_fetch（抓取 URL 内容）

```
输入: urls (单个或数组), format?, max_characters_per_url?, include_images?
输出: 归一化的抓取结果列表（Markdown）
后端: services/search-providers（当前激活 Tavily）
特殊: 部分 URL 失败不会中断，结果中明确标记成功/失败
```

**与 search-providers 的分工**：

| 职责 | 负责方 |
|------|--------|
| Zod 参数验证、签名稳定 | `web-search.ts` / `web-fetch.ts` |
| 调用 SDK、参数映射、响应归一化 | `search-providers/{provider}.ts` |
| Markdown 渲染、tool_calls 输出 | `web-search.ts` / `web-fetch.ts` |
| 配置加载、provider 切换 | `config/tools/{provider}` + `search-providers/registry` |

### 4.6 任务管理工具

#### todo_write / todo_read

```
todo_write 输入: 完整 todos 数组，每项仅含 content、status
todo_read 输入: 空对象
输出: 当前 session/context scope 的完整任务列表
状态: pending, in_progress, completed
约束: 最多 10 项，单项 content 最多 100 个 Unicode 字符
```

数组顺序是计划顺序，不是严格队列；允许多个 `in_progress`，它们可以不相邻。运行时按 session 隔离，消息历史中最后一次成功 `todo_write` 是恢复事实源，Web/TUI 只消费正式 snapshot/event。详见 [`todo-list/architecture.md`](./todo-list/architecture.md)。

---

## 五、Design Patterns（设计模式）

### 5.1 工厂模式

使用 `Tool.define()` 工厂函数创建工具，确保所有工具符合统一接口。

### 5.2 策略模式

edit 工具使用多种替换策略，按优先级尝试：

1. SimpleReplacer - 精确匹配
2. LineTrimmedReplacer - 行修剪匹配
3. WhitespaceNormalizedReplacer - 空格规范化
4. IndentationFlexibleReplacer - 缩进灵活匹配
5. ...更多策略

### 5.3 模板方法模式

所有工具遵循相同的执行流程：
1. 参数验证（由 Zod Schema 自动完成）
2. 执行核心逻辑
3. 格式化输出
4. 返回结果

---

## 六、Output Limits（输出限制）

### 6.1 限制配置

| 工具 | 限制项 | 默认值 |
|------|--------|--------|
| read | 行数 | 2,000 |
| read | 行长 | 2,000 字符 |
| bash | 聊天或摘要中的单条前台结果 | 同时满足 32,000 个 UTF-16 单元和 64 KiB UTF-8，包含状态、日志提示和现有元数据 |
| bash | 硬超时 | 纯前台默认120秒；自动或显式后台默认不限时，自动转换不重置显式截止 |
| glob | 结果数 | 100 |
| grep | 匹配数 | 100 |
| web_fetch | 响应大小 | 5 MB |
| web_fetch | 超时 | 30 秒 |

### 6.2 截断处理

当输出超出限制时：
1. 截断到限制值
2. 在输出末尾添加截断提示
3. 提示中包含总数信息

`list`、`glob`、`web_search`、`web_fetch` 在原显示截断后保存本次已取得的内容，返回原内联内容和文件引用。短输出不落盘；条目数、扫描或 provider 的限制保持原语义，文件不包含未采集的数据。文件位于本次环境登记的归属会话 `tool-results/<safe-callId>-<UUID>.txt`，重复调用 ID 不会覆盖。

前台 Bash 分别解码 stdout 和 stderr，移除终端控制序列后，按文字到达顺序合并。需要截断时，先为状态、元数据、省略单元数和日志提示留出空间，剩余额度约 30% 留开头、70% 留末尾。非零退出码显示在模型结果中，终端从结构化结果显示系统退出码。

Bash 从命令开始把两根管道的原始字节写入同一目录的 `<jobId>.log`。单文件上限 10 MiB（10,485,760 字节，含标记），超过时只保留开头，并在提示里说明。实际 stdio close 且文件关闭成功后才给出 Full output；运行中、取消或捕获提前结束明确区分。保存失败不改变命令结果，原内联内容仍可用。文件随根会话保留，详见 [session-storage 接口](../services/session-storage/dfd-interface.md#24-超长工具输出第二期-a)。

示例：
```
... (truncated, showing 100 of 256 files)
```

---

## 七、Error Handling（错误处理）

### 7.1 错误类型

| 错误类型 | 场景 | 处理方式 |
|----------|------|----------|
| FileNotFoundError | 文件不存在 | 返回错误信息 |
| PermissionDeniedError | 无文件权限 | 返回错误信息 |
| BinaryFileError | 尝试读取二进制 | 拒绝并提示 |
| timed_out | shell job 生命周期到点 | Registry 杀进程树并返回已有输出 |
| InvalidParameterError | 参数无效 | 由 Zod 自动处理 |

### 7.2 错误返回格式

```typescript
{
  content: '',
  error: {
    type: 'FileNotFoundError',
    message: 'File not found: /path/to/file'
  }
}
```

---

## 八、Dependencies（依赖）

### 8.1 外部依赖

| 依赖 | 用途 |
|------|------|
| zod | 参数验证 |
| ripgrep | glob/grep 实现 |
| turndown | HTML 转 Markdown |

### 8.2 内部依赖

工具模块原则上不依赖其他业务模块，保持纯净。

**例外：bash、task 和 agent 工具**

bash 工具需要依赖业务模块：

| 依赖模块 | 调用接口 | 用途 |
|----------|----------|------|
| utils/command-parser | `getCommandRoots()` | 解析命令，提取命令头部列表 |
| utils/command-parser | `detectPaths()` | 检测命令中的路径参数 |
| utils/command-parser | `matchesPattern()` | 匹配 bash 权限模式 |
| utils/paths | `contains()` | 检查路径是否在项目目录内 |
| Shell | `acceptable()` | 获取兼容的 shell 路径 |
| Shell | `killTree()` | 清理超时/取消的进程树 |
| Permission | `ask()` | 请求命令执行确认 |
| Policy | `isCritical()` | 检查是否为关键操作 |

task 与 agent 分别依赖自己的运行时：

| 依赖模块 | 调用接口 | 用途 |
|----------|----------|------|
| shell-jobs | `ShellJobRegistry.list/output/kill()` | task 管理自己的 ShellJob |
| agents | `SessionSubagentHost` | agent 管理子代理实例与执行，见 [现行契约](../agents/dfd-interface.md) |

**依赖理由**：
- bash 工具的权限粒度需要到命令级别
- task 复用 ShellJobRegistry；agent 是子代理入口，调用 SessionSubagentHost
- ToolScheduler 无法解析 bash 命令内容
- 这些依赖是特殊工具的需求，不适用于其他工具

---

## 九、Extension Points（扩展点）

### 9.1 网络工具的 provider 扩展

`web_search` / `web_fetch` 是 `tools` 入口，后端通过 `services/search-providers/` 扩展。新增一个 provider 不需要改 `web-search.ts` / `web-fetch.ts`，只需在 search-providers 注册新 adapter 即可。详见 `docs/tools/search-providers/architecture.md`。

### 9.2 模块自带工具与 MCP 工具

模块自带工具和 MCP 工具不在本模块下，但需遵循相同的 Tool 接口定义。统一的接口由 `tools/types.ts` 维护。

---

## 十、文档自检

- [x] 架构服务于 goals-duty.md 中定义的职责
- [x] 每个工具的职责单一、边界清晰
- [x] 设计模式选择有明确理由
- [x] 错误处理策略明确
- [x] 输出限制有合理默认值
