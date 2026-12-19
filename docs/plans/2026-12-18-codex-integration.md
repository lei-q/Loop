# Loop 接入 Codex 方案（app-server 版，2026-12-18）

> 状态：方案，未实施。
> 本文的接口与行为都已在本机核实：
> - `codex-cli 0.174.0` 与 npm 最新的 `0.179.0`；
> - `codex app-server generate-ts` 生成的协议类型；
> - LiteLLM `1.114.1` 源码；
> - Loop 官方网关（`api.callfansai.com`）的实测结果，见 §3.2。

## 0. 结论

把 Codex 接成 Loop 的 **「电脑任务」执行器**，与 `phone_task` 并列。对话模型可以调用 `computer_task`，把电脑上的事交给本地 Codex 去做，例如：
- 整理文件
- 写脚本、跑脚本
- 处理表格和素材
- 跑命令

接入方式与两条限定：
- **直接接 `codex app-server`**，不用 SDK。app-server 是 stdio JSON-RPC 的常驻进程，一开始就有这些能力：
  - 审批请求
  - 逐字流式
  - 中断（`turn/interrupt`）
  - 宿主侧自定义工具
  - 实时 token 用量
- **Codex 二进制由 Loop 自带管理**：锁定版本，首次使用时下载。不依赖、也不探测用户自己装的 codex。
- **模型共用 Loop 已配置的服务商**：只要服务商提供 Responses API 即可。Loop 官方网关已实测可用。

不做的两件事：
- **不用 Codex 替换对话 harness**：Loop 自己的对话工具、按钮、记忆和撤销、污染判定都要重写。
- **不让 Codex 碰手机**：手机的安全底线在 `engine/` 和原语网关那条路径上。

## 1. 定位

| 选项 | 结论 | 理由 |
|---|---|---|
| Codex 作为第三个对话 harness | 不做 | 要重写 `loop-tools.ts` 里的 25 个工具、`propose_action` 按钮、记忆撤销和 tainted 判定 |
| Codex 操作手机 | 不做 | 绕过网关的提交放行、冻结和接管 |
| **Codex 作为「电脑任务」执行器** | **做** | 补上路线图 §三.4、§三.5 留下的空白（本机命令、文件处理）。Codex 自带沙箱（macOS seatbelt / Linux landlock）、审批策略和工作目录限制。整体形态与 `phone_task` 相同：登记、后台执行、卡片、结束后唤醒对话 |

## 2. 二进制：Loop 管理，锁定版本

- **app-server 并非独立程序**，它是 `codex` 原生二进制的子命令。所以二进制不可省，但可以由 Loop 自己管理，不依赖用户的安装。
- **体积**：darwin-arm64 安装后约 **380 MB**，其中主程序 266 MB，另有 `rg` 等辅助程序。win32-x64 约 500 MB。**不打进安装包**，否则会让 dmg 增大几倍，Loop 的发版也会被 Codex 的节奏牵着走。
- **获取**：做法同 adb（`~/.loop/platform-tools`）。用户第一次启用「电脑任务」时，Loop 把锁定版本 `CODEX_VERSION` 下载到 `~/.loop/codex/<version>/`。
  - 来源：npm 平台包 `@openai/codex@<ver>-<platform>`。国内走 npmmirror，海外走 registry.npmjs.org。
  - 先用 `dist.integrity`（sha512）校验，再解压，最后原子改名。
  - 支持进度、取消和失败重试。UI 复用 `adbInstall` 那一套。
- **不探测用户的 codex**：只检查自带目录里锁定版本是否存在且校验通过；没有就引导下载。开发者可以在 `settings.json` 里设置 `codex.path` 指向任意二进制，这只用于调试。
- **升级**：`CODEX_VERSION` 写在 `agent/src/codex/version.ts`，随 Loop 发版一起升级。旧版本目录在新版本可用之后删除。升级前在 CI 里用 `generate-ts` 生成协议类型，与仓库里的快照做 diff（见 §3.9）。
- **隔离**：`CODEX_HOME=~/.loop/codex/home`。会话、配置和 MCP 都和用户自己的 `~/.codex` 互不影响，也不需要 `codex login`。

## 3. 各环节细则

### 3.1 进程拓扑

```
Loop (Rust) ──stdio JSON-RPC──▶ agent/ (Bun) ──stdio JSON-RPC──▶ codex app-server
                ▲  computer_task_*                     │  thread/* turn/* + 反向请求
                └──── computer_task_event / approve ◀──┘
```

- 由 `agent/` 拉起并持有 app-server 子进程：
  - 第一次有电脑任务时启动；
  - 空闲 10 分钟后关闭；
  - 崩溃后由下一个任务重新拉起。
- **为什么放在 `agent/`**：模型路由（`router.ts`）、审批卡片（`ext/tools.ts` 的 `askLoop`）、审计（`ext/audit`）、hooks 和流式节流（`streamToLoop`）都已经在这里。Rust 侧只管任务表、卡片、预算和唤醒，与 `phone_task` 的分工一致。
- 新建目录 `agent/src/codex/`：

| 文件 | 职责 |
|---|---|
| `server.ts` | 子进程生命周期；JSON-RPC 收发，可复用 `engine/src/shared/rpc.ts` 的思路；`initialize` 握手 |
| `provider.ts` | 把 Loop 的服务商转换成 Codex 的 `model_providers`（见 §3.2） |
| `task.ts` | 一个电脑任务：调用 `thread/start` 或 `thread/resume`，再调用 `turn/start`，然后消费事件 |
| `events.ts` | 把 Codex 的通知映射成 Loop 事件（见 §3.5） |
| `approvals.ts` | 处理反向请求：审批、`requestUserInput`、动态工具调用（见 §3.6） |
| `protocol.snapshot.ts` | 用 `generate-ts` 生成、只保留用到部分的类型快照 |

- 所有启动参数一律由 `server.ts` 拼装（`-c key=value` 加 `env`），不读取任何 `config.toml`。

### 3.2 模型：共用 Loop 的服务商

**Codex 侧的硬约束**：二进制只认 Responses API。在 0.174 的二进制里能找到这条报错：`` `wire_api = "chat"` is no longer supported. ``。所以服务商必须提供 `/v1/responses`。

**Loop 官方网关（LiteLLM）核实结果**

源码层面（LiteLLM 1.114.1）：
- 原生提供 Responses 的服务商只有这几家：OpenAI、Azure、Azure AI、xAI、Vertex AI、BigModel、Sail、OpenCode Go。
- **其余服务商**（包括 Anthropic、DeepSeek、Qwen 等）**由 LiteLLM 自动桥接**：把 Responses 请求转成 Chat Completions 发给上游，再把结果转回来（`litellm/responses/litellm_completion_transformation/`）。
- 桥接层处理了这些内容：
  - function call
  - Codex 用的 `custom` 自由格式工具，例如 `apply_patch`（转成 function 后再还原为 `custom_tool_call`）
  - reasoning item
  - 流式事件

实测（用 Loop 官方 key，直接请求 `/v1/responses`）：

| 模型 | function 工具 | 流式（SSE 事件） | custom 工具 `apply_patch` | `codex exec` 端到端（只读读文件） |
|---|---|---|---|---|
| `deepseek-v4.1-flash-1017` | ✅ | ✅（含 reasoning summary delta） | ✅ | ✅：执行 `cat a.txt` 并正确回答。input 21.7k tokens，其中缓存命中 18.9k |
| `claude-sonnet-5-5` | ✅ | ✅ | ✅ | ⚠️ `codex exec` 关闭 `web_search` 后通过（3/3），input 29.9k tokens，没有缓存命中；**app-server 必然 400**，原因见下 |

Claude 返回 400 的原因（截获 Codex 的请求后，逐个字段排查得出）：
1. `prompt_cache_key`：Codex 每次请求都带这个参数，LiteLLM 转给 Anthropic 时报 `UnsupportedParamsError`。
   - `codex exec` 能通过，是因为 LiteLLM 1.110 会按 User-Agent 判断：以 `codex_` 开头的请求自动开启 `drop_params`（`should_auto_drop_params_for_agentic_cli`）。
   - 而 app-server 发出的 User-Agent 以 `clientInfo.name` 开头，实测为 `loop/0.174.0 …`，所以享受不到这个待遇，**每次都会 400**。
   - 修法放在网关：只对 `/v1/responses` 桥接路径丢掉 `prompt_cache_key`。补丁方案见 fast-sso 仓库 `docs/plans/2026-12-19-responses-bridge-drop-prompt-cache-key.md`。
   - Loop 侧不靠伪造 Codex 的 User-Agent 来绕过：那样会连带打开 Codex 的其他特判，网关的来源统计也会出错。
2. Codex 内置的 `web_search` 工具（`type: "web_search"`）桥接到 Anthropic 后被上游拒绝。
   - Codex 的内置搜索由 OpenAI 托管执行，经过桥接的非 OpenAI 模型本来就用不了。
   - 所以对非 OpenAI 原生的路由固定 `web_search="disabled"`。
   - 联网查资料改由 Loop 自己提供（见 §3.6「联网与自学」）。

其他观察：
- Codex 对这些模型会提示 `Model metadata ... not found`，然后使用兜底元数据。上下文窗口、截断阈值等是猜的。Loop 侧要通过 `model_context_window` 和 `model_auto_compact_token_limit` 显式传入（数据取自 `router.ts` 的 `contextWindow`）。
- 第一轮光是系统提示加工具定义就有约 2–3 万 token。**Claude 经过桥接后没有缓存命中**，每一轮都按全价计费；DeepSeek 命中了缓存。默认模型建议选缓存友好的。

**转换规则（`provider.ts`）**

```toml
# 等价于 -c 参数，不落盘
model_provider = "loop_<id>"
model = "<route.model>"
model_providers.loop_<id> = { name = "<name>", base_url = "<baseUrl>", env_key = "LOOP_CODEX_KEY",
                              wire_api = "responses", http_headers = { "X-OneCloud-App" = "loop" },
                              request_max_retries = 2, stream_max_retries = 2 }
model_context_window = <contextWindow>
web_search = "disabled"   # 仅 OpenAI 原生路由 + 自学开时为 "live"
```

- key 只通过子进程的 `env.LOOP_CODEX_KEY` 传入，不出现在命令行或日志里。
- 「Loop 官方」服务商使用账号托管的 key（与 `managedBy` 相同），按积分扣费。

**哪些服务商能选**

| 服务商 | 能否用于电脑任务 | 依据 |
|---|---|---|
| Loop 官方（LiteLLM） | ✅ | 已实测 |
| OpenAI 官方 | ✅ | 原生 Responses |
| 其他 `openai` 协议服务商（qwen / deepseek / ark 直连、uhub 等） | 未知 | 由「检测」按钮实际调用一次 `/responses`（带一个 function 工具和一个 custom 工具），通过才允许选择，结果记在服务商上（`responses: "yes" \| "no"`） |
| `anthropic` 协议服务商 | ❌ | 没有 `/responses`。本期不做本地转换代理；如有需要，引导用户改走 Loop 官方或其他 LiteLLM 网关 |

**设置入口**：在「设置 → 模型 → 用哪个模型」增加一行 **「电脑任务」**（cap 为 `computer`），与「手机操作」并列。服务商下拉框里只有通过检测的服务商可选，其余置灰并写明原因。

**计费**：
- `thread/tokenUsage/updated` 给出实时用量，结束时取 `turn/completed` 的 usage。
- 按路由的 `price` 写入账本（`billing.rs`），模型名记为 `codex:<model>`。
- `cached_input_tokens` 按缓存价计费，`reasoning_output_tokens` 计入输出。

### 3.3 协议（agent ↔ Loop）

| 方向 | 方法 | 作用 |
|---|---|---|
| Loop → agent | `computer_task_start {taskId, threadId, goal, workdir, extraDirs[], network, readOnly, codexThreadId?, images?, outputSchema?}` | 立即返回 `{accepted}`，任务在后台执行 |
| Loop → agent | `computer_task_stop {taskId, reason}` | 对应 `turn/interrupt` |
| Loop → agent | `computer_task_steer {taskId, text}` | 对应 `turn/steer`：用户在任务进行中补一句话 |
| Loop → agent | `codex_status {}` | 返回二进制是否就绪、版本、app-server 是否在运行，供设置页使用 |
| agent → Loop（通知） | `computer_task_event {taskId, seq, kind, …}` | 进度事件（见 §3.5） |
| agent → Loop（通知） | `computer_task_finished {taskId, status, summary, codexThreadId, usage, costCny, files, diff?}` | 终态以这一条为准 |
| agent → Loop（请求） | `approve {kind:"computer", …}` | 复用现有审批卡片 |
| agent → Loop（请求） | `tool {name, args}` | 动态工具回调 Loop（只读，见 §3.6） |

- 不走同步 `agent.call`，因为现有调用有超时（`agent.rs:513`），而 Codex 任务以分钟计。
- 并发：同一时刻默认只跑 1 个 Codex 任务（可配置为 2），多出的排队。
- `agent/` 或 app-server 进程退出时，正在执行的任务标记为 `interrupted`。卡片上提供「继续」：`thread/resume` 之后发一条「继续上次的任务」。不会自动续跑。

### 3.4 宿主侧（Rust）

- 新模块 `crates/loop-core/src/computer_task/`，结构照搬 `phone_task/`：`mod.rs` 管任务表和卡片，`session.rs` 管事件、预算、中止和唤醒。
- 迁移文件 `migrations/NNN_computer_task.sql`：
  - `computer_task(id, thread_id, goal, workdir, status, codex_thread_id, model, cost_cny, started_at, finished_at, summary)`
  - `computer_task_event(task_id, seq, kind, payload, at)`
- **预算**：`maxMinutes` 默认 15，`maxCostCny` 默认 5。根据实时 token 用量判断，超限就调用 `computer_task_stop`。
- **Tauri 命令**：`loop_computer_task_{list,get,stop,steer,resume}` 和 `loop_codex_{status,install,cancel}`，在 `dispatch.rs` 里登记。
- **唤醒对话**：结束后复用 `ChatRequest.wake`，把 summary 和改动文件清单交给对话模型。**这一轮一律标记为 tainted**。

### 3.5 事件映射

| app-server 通知 | Loop 显示 |
|---|---|
| `item/agentMessage/delta` | 卡片上的进度文字逐字出现；最后一条 `agent_message` 作为结论 |
| `item/reasoning/summaryTextDelta` | 思考时间线（仅在思考开关打开时显示） |
| `item/started` / `item/completed` 中的 `commandExecution` | step「运行 `cmd`」；展开可看输出（截断到 4 KB）和退出码 |
| `item/commandExecution/outputDelta` | 命令输出实时滚动（仅在卡片展开时转发） |
| `fileChange`、`turn/diff/updated` | step「改了 N 个文件」；结束时汇总成 `files` 和 diff |
| `mcpToolCall`、`dynamicToolCall` | step「查 …」 |
| `turn/plan/updated` | 卡片上的小清单（与对话的工作单分开） |
| `thread/tokenUsage/updated` | 实时花费，用于预算判断 |
| `turn/completed`、`error` | 终态 |

agent 侧把事件按 80 ms 合并后发出，节流方式与 `streamToLoop` 相同。未知的通知直接忽略，以保持前向兼容。

### 3.6 反向请求：审批、提问、动态工具

- `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`：
  - 转成 `approve {kind:"computer"}`，复用「这一次 / 本话题 / 一直 / 拒绝」四档。
  - 「一直」按「命令前缀 + 工作目录」记忆。
  - 5 分钟没有回答视为拒绝。
  - 每次都写入审计日志（`ext/audit`，`scope:"computer"`），用户在审计页能看到。
- `item/tool/requestUserInput`：Codex 想问用户问题。卡片里显示问题，用户的回答原样交回。
- `item/tool/call`（动态工具）：通过 `thread/start` 注册少量**只读**的 Loop 工具，例如 `loop_list_accounts`、`loop_recent_runs`、`loop_get_persona`。这样 Codex 能看到 Loop 的上下文，而不需要另起一个 MCP。
  - 写入类工具一律不注册：要改 Loop 的数据，只能回到对话里做，那里有撤销。
  - 动态工具属于实验 API，`initialize` 时要声明能力。只读的 Loop 上下文工具等核心流程稳定后再加，放在 P2。

**联网与自学**：电脑任务的联网跟随「设置 → 自学」（`webResearch`，默认开）。网络访问分两种，规则不同：

| 类型 | 自学开 | 自学关 |
|---|---|---|
| 查资料：搜索、读网页 | 开：注册 Loop 自己的 `web_search` / `fetch_page` 动态工具，复用 `agent/src/web.ts`，走 Bing，国内不需要 key | 关：不注册 |
| 沙箱内命令联网：`curl`、`pip install`、`npm i` 等 | 默认关；用户明确要求，或某个技能声明需要时才开，开之前弹审批 | 同左 |

- **为什么查资料要用 Loop 自己的工具，不用 Codex 内置搜索**：
  - 内置搜索只对 OpenAI 原生模型有效。
  - Loop 工具返回的结果会被标记为「读过别人写的内容」，之后的写入和唤醒都按 tainted 处理（§3.7-5）。
  - 和手机任务共用一套自学开关和一个搜索实现。
- **动态工具因此提前到 P1**：只注册 `web_search` / `fetch_page` 两个，其余只读的 Loop 工具仍放在 P2。

### 3.7 安全底线（不随设置放宽）

1. **工作目录**：默认 `~/.loop/workspace/<taskId>/`。以下两种情况才会把目录加入可写范围：
   - 用户在对话里 @ 了某个文件夹；
   - 用户在设置里登记了「可让 Loop 改的文件夹」。

   `$HOME`、`~/.loop`、`~/.codex` 和 Loop 数据目录**永远不可写**。
2. **沙箱**：只用 `read-only` 或 `workspace-write`。`danger-full-access` 和 `--dangerously-bypass-*` 在 `server.ts` 里直接抛错，并有测试覆盖。
3. **审批策略**：固定为 `on-request`，审批走 Loop 的卡片（§3.6）。**不使用** Codex 的自动审阅（`approvals_reviewer=auto_review`）。
4. **网络**：
   - **查资料**跟随自学开关，走 Loop 的动态工具（§3.6）。
   - **沙箱内命令联网**默认关闭（`sandbox_workspace_write.network_access=false`），打开前必须审批。
   - Codex 内置的 `web_search` 只在 OpenAI 原生路由、并且自学打开时才启用；其余情况一律设为 `disabled`。
5. **污染传递**：对话这一轮已经读过屏幕、网页或附件时，`computer_task` 只能以只读方式启动；需要写入时，必须由用户点按钮确认。
6. **环境变量**：子进程只拿到 `baseEnv()` 白名单，外加 `CODEX_HOME` 和 `LOOP_CODEX_KEY`。其他服务商的 key、云机 AK/SK、Loop 账号 token 都不传。
7. **不给手机**：`PATH` 里剔除 `~/.loop/platform-tools`，也不注册任何与手机相关的动态工具。
8. **MCP**：`CODEX_HOME` 是隔离的，默认没有任何 MCP。用户自己配置的 MCP 不会自动带进来。

### 3.8 对话侧与界面

- `loop-tools.ts` 新增三个工具：
  - `computer_task {goal, folder?, network?, readOnly?}`
  - `computer_task_stop {id}`
  - `computer_task_steer {id, text}`

  电脑任务的模型没有配置好、或者二进制没有就绪时，这三个工具**不注册**，`about_loop` 里如实说明。
- `CHAT_SYSTEM` 补一段分工说明：手机上的事用 `phone_task`，电脑上的文件、脚本和数据用 `computer_task`，不要用 `adb_shell` 或本地 shell 代替。
- 传给 Codex 的指令放在 `thread/start.developerInstructions`，要求三点：
  - 用中文汇报；
  - 只在工作目录内改动；
  - 结束时用一段话说明做了什么、产物放在哪里。
- 需要结构化结果时，在 `turn/start` 里带上 `outputSchema`。
- 同一个对话话题里的后续任务复用 `codexThreadId`，换了话题就开新线程。
- 设置页：
  - 「电脑任务」一行；
  - 引擎状态：未下载、下载中、就绪、版本号；
  - 「允许联网」「可写文件夹」两个选项。
- 对话卡片：
  - 进度清单、步骤和逐字输出；
  - 改动的文件，可点开在 Finder 中显示；
  - 审批和提问内联显示；
  - 停止、补充说明、继续三个按钮。

### 3.9 测试与评测

- **`agent/src/codex/*.test.ts`**：用假的 app-server（一个脚本，按预录的 JSON-RPC 对话回放）测试以下情况：
  - 握手
  - 事件映射
  - 审批的四档决定和超时拒绝
  - `requestUserInput`
  - 中断
  - 进程崩溃后标为 `interrupted`
  - 未知通知被忽略
  - 禁用 `danger-full-access`
  - env 白名单
  - provider 转换（key 不出现在 argv 中）
- **协议快照**：CI 用锁定版本跑 `codex app-server generate-ts`，与 `protocol.snapshot.ts` 用到的字段做 diff，有破坏性变化时失败。
- **服务商检测**：用本地假的 `/responses` 服务器测试「检测」按钮的通过与不通过两种情况。
- **Rust 侧**：任务状态机、预算超限、中断，以及唤醒时带上 tainted 标记。
- **评测集 `agent/eval/computer/`**：10 条真实任务（截图归档、CSV 转周报、批量压缩素材等）。分别在 DeepSeek 和 Claude（经 Loop 官方网关）上记录成功率、时长和花费，作为选默认模型的依据。

## 4. 分期

| 期 | 内容 | 验收 |
|---|---|---|
| P0 地基（1.5 天） | 二进制下载、校验、版本管理；`server.ts` 握手；`provider.ts`；设置页显示状态和「检测」按钮 | 全新机器上能一键下载并就绪；Loop 官方 + DeepSeek 通过检测；`anthropic` 协议的服务商置灰并写明原因 |
| P1 闭环（4.5 天） | `computer_task`、stop、steer；Rust 任务表和卡片；事件映射；审批卡片；预算；唤醒对话；联网工具 `web_search` / `fetch_page`（跟随自学开关）；安全底线 1–8 | 对话里说「把桌面上的 PDF 按月份归到 workspace 里」，从开始到完成全程有逐字进度；写到工作区以外会弹审批，拒绝后 Codex 会换别的办法；2 秒内能停下；单元测试全部通过 |
| P2 扩展（按需） | 只读动态工具；技能声明 `computer` 能力；评测集与默认模型选择 | 按需求推进，不预先排期 |

## 5. 风险与待确认

1. **app-server 标注为 experimental**：靠锁定版本、协议快照 diff 和宽松解析三层来兜底。升级 Codex 是一件有计划的事，不会被动发生。
2. **网关补丁是 Claude 路由的前置条件**：fast-sso 的补丁上线之前，电脑任务只能选 DeepSeek 这类不拒绝 `prompt_cache_key` 的模型。P0 的「检测」按钮要用 app-server 真实发一轮请求，不能只调一次 `/responses`，这样 Claude 才会被如实判为不可用。
3. **Claude 经桥接后没有命中缓存**：每轮按全价计输入，一个任务可能达到几十万 token。默认模型建议选缓存友好的（DeepSeek 实测命中了缓存），Claude 作为可选项，并显示花费预估。
4. **非 OpenAI 模型适配 Codex 的效果**：Codex 的提示词和工具是按 OpenAI 模型调过的。这一点靠评测集来衡量，不预设结论。
5. **Windows**：二进制约 500 MB，沙箱能力也比 macOS / Linux 弱。Windows 首期只开放只读，或者明确标注为「实验」。
6. **与 `local/shell.ts` 的关系**：Codex 稳定之后，对话里开发者模式的通用 shell 可以考虑下线，统一走 Codex 的沙箱。这件事以后另行决定。
