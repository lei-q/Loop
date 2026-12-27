# Loop · 技术设计 TECH_DESIGN

> 日期：2026-11-17（第 3 版）。依据：DEV_DOC / UI_SPEC / PLAN / MVP / loop.html 与深度访谈。本文中的决定覆盖 PLAN.md §2 的架构与技术选型。
> 配套：`IMPL_PLAN.md`（实施计划）、`MVP.md`（最小可交付版本）。
> 版本说明：第 2 版曾把技能改为「给模型看的使用手册」，第 3 版按用户确认**还原为声明式技能脚本 + 看屏幕兜底**；第 2 版新增的 Agent 底座选型、受控工具网关、提交令牌、进度标记续跑保留，并改为服务于脚本执行。

> 当前目录、进程职责及验收入口见 [架构核对](ARCHITECTURE.md)。下文记录早期方案。

## Context
`doc/` 描述的最终产品是 **Loop**：本地桌面软件，通过 ADB 操作 1–5 部手机（真机或云手机），用「脚本优先、看屏幕兜底」的方式替创作者长期运营社媒账号；用户每天打开一次，处理几件「需要你」的事。原文档按 9 人团队 + 云端服务设计，现实是 **1 人 + AI**。仓库里已有跑通的 Tauri 群控代码（adb 发现、scrcpy 投屏、WebCodecs 解码、一控多、批量），作为设备层地基复用，UI 与产品形态按 Loop 重写。

## 一、访谈结论（覆盖原文档的决定）

| 维度 | 决定 | 对原文档的改动 |
|---|---|---|
| 产品 | **Loop 就是最终产品**；echo-hand 只是技术验证 | 群控墙/批量面板降级为开发者调试页 |
| 人力 | 1 人 + AI | 10 周 9 人 → 约 9 周 1 人，范围大幅收缩 |
| 手机 | 自有真机（USB/WiFi）+ 云手机，统一抽象为 adb 端点 | 云手机「一键新机/换 IP」作为可选能力（provider 适配器） |
| 运行位置 | **本地优先**：编排、技能运行时、数据都在本机；只有大模型走云 API | 去掉云端 Go/Python/Postgres/S3 |
| 常驻 | 桌面端托盘常驻；核心做成可独立运行的 daemon，以后可放到小主机/云 | 关机期间任务顺延 |
| Agent 底座 | **不引入通用 Agent 框架**；Rust 自建技能运行时与受控网关（状态、拦截、回放），TS 进程只负责调用模型 | 理由见 §二 |
| 技能 | 声明式脚本（步骤 + 选择器 + 断言 + 安全点），**脚本优先、看屏幕兜底** | 与 PLAN.md §4.3 一致 |
| 技能生产 | Agent 在真机上探索生成脚本草稿 → 开发者审定入库；运行时兜底成功的新路径生成「待审补丁」，确认后合入 | 不自动改脚本 |
| 模型 | 多模型路由：高频看屏幕/回复用国产低价模型，写文案/对话/探索用 Claude | 每号每天 ≤ ¥0.8 |
| 平台 | **只做小红书** | TikTok 推到 MVP 之后 |
| 技能清单 | 晨检、读数据+爆了、回评论+确认流、发布、养号 | — |
| UI | 核心页严格按 UI_SPEC token；省略 Storybook/视觉回归/复杂引导动效 | — |
| 现有代码 | 复用设备层，重写 UI | — |
| 首批用户 | 先自用（5 部手机 ~10 个号）跑稳 2 周，再给 3–5 位种子用户（自带手机与 API Key） | 不做注册/计费/自助开通 |
| 网络 | MVP 只检测出口 IP/城市并展示，不做代理 | echo-proxy App 推后 |
| 发现新评论 | 定时巡检为主 + 轮询 `dumpsys notification` 提前触发 | — |
| 安全边界 | 脚本和模型**都只能**经由 Rust 网关操作设备；接管、队列、提交放行、「只能由你」都在网关强制 | — |

## 二、Agent 底座选型

### 2.1 底座要解决的问题
手机 Agent 出事，通常不是模型不够聪明，而是：① 在高危操作上失控（重复发送、误点付款）；② 中途崩溃或被接管后不能正确续跑；③ 出错后说不清哪一步错了。所以底座必须提供：**步骤级可恢复、动作可拦截/审批、每步可回放诊断**。Loop 还有通用框架都没有的需求：**每部手机一条队列与抢占、人随时接管同一部手机、作息与错开**。

### 2.2 三个候选的判断

| 候选 | 判断 | 关键理由 |
|---|---|---|
| **LangGraph** | 借鉴思路，不作为底座 | ① checkpoint 保存的是**图的状态**，手机屏幕状态不在里面；崩溃或接管后手机早已不在当时的画面，续跑必须重新观察屏幕并导航回来，而不是恢复图状态。② interrupt 恢复时会**从头重跑整个节点**，中断前的副作用会再执行一次——对「点发送」这类不可撤销的操作是危险的，用它也得自己做幂等。③ 审批若放在模型所在的框架里，「只能由你」就不是硬约束，它必须放在设备网关里。④ Loop 的技能是**线性步骤 + 循环 + 安全点**的脚本，一个几百行的 Rust 解释器就能执行，引入图引擎是用大工具解决小问题，还要承担 Python/JS 依赖与状态 schema。⑤ 队列、抢占、接管它都不管，仍需自研。 |
| **OpenHarness** | 不采用 | 权限模式和审批面向编码 Agent 的文件路径和命令，不是「这一下点击是不是在发送回复」；生态和生产案例少；接入后状态流转、队列、接管仍需自研。 |
| **Pi**（pi-mono） | 作为参考 | 借鉴它的取舍：工具少、提示短、模型供应商一层抽象——用在看屏幕兜底和技能探索的模型调用上。但状态、权限、审批它都不管，不能当调度核心。 |

### 2.3 结论：自建一个「窄」底座
- **技能运行时、持久化、拦截、回放都放在 Rust**：这些都围绕「设备上的副作用」，只有离设备最近的一层能可靠做到，且与模型进程隔离（模型进程崩溃、被评论内容注入、判断出错，都绕不过网关）。
- **模型调用保持极薄**（TS）：看屏幕定位、读取内容、写回复/文案、探索新技能。模型供应商抽象用 Vercel AI SDK（也可换 pi-ai）。
- **自建是可控的**：需要的只是「脚本解释器 + 追加写的步骤日志 + 进度标记 + 提交令牌 + 每手机锁」，用 SQLite 即可；而用框架也省不掉这些，因为它们都依赖设备状态。
- **何时重新评估**：出现大量跨天、多分支、需要可视化编辑的长流程（达人建联、外贸跟单）时，可只在「Loop 规划层」引入 LangGraph，执行底座不变。

## 三、技术设计

### 3.1 进程与模块
```
Tauri App（React + TS + Zustand，UI_SPEC token）
  │  Tauri invoke（命令）+ 事件流（Store 归一化刷新）+ 本地 WS（视频/接管输入）
loop-daemon（Rust lib，MVP 内嵌在 Tauri 进程；同一个 lib 另出 `loopd` headless bin）
  ├ device     adb 端点(USB/WiFi/云手机)、心跳、observe(截图+UI 树)、act(点/滑/输入/按键/启动)
  ├ mirror     scrcpy-server 会话、视频广播、接管输入通道（复用现有）
  ├ runtime    技能脚本解释器：选择器匹配→执行→断言；安全点/原子块；失败→看屏幕兜底
  ├ gateway    设备唯一入口（脚本和模型都走这里）：提交令牌、只能由你检测、接管拒绝、每步写日志
  ├ runlog     Run 的追加写步骤日志 + 进度标记（幂等）+ 截图落盘 → 恢复与操作轨迹
  ├ orchestr.  每手机一队列、优先级、抢占（只在安全点）、作息/时区、切换间隔、发布错开、重试熔断
  ├ policy     信任度（先给我看/抽查20%/放心）+ 只能由你（付款/验证码/人脸/登录）常量锁定
  ├ store      SQLite(WAL) + FTS5；截图落盘 app_data/runs/<run_id>/
  ├ ledger     每次模型调用记账，按号/天预算熔断
  └ agent_bridge  拉起并监管 Agent 进程，JSON-RPC 2.0 over stdio，崩溃自动重启
loop-agent（TypeScript，`bun build --compile` 成单文件，作为 Tauri externalBin）
  ├ router     按「能力」选模型（Vercel AI SDK：Anthropic / Qwen-VL / 豆包 / DeepSeek）
  ├ 能力       locate · extract · reply · caption · classify_sensitive · summary · chat · explore
  └ explore 时只调用 daemon 网关提供的工具，不直连 adb
```
关键原则：**确定性的东西在 Rust（安全、调度、执行），不确定的东西在 TS（模型）**。daemon 不依赖 UI，关窗口只进托盘。

### 3.2 目录
```
Cargo workspace
  crates/loop-device   ← 迁入 src-tauri/src/core/{adb,scrcpy,control,h264}.rs + server.rs
  crates/loop-core     domain、store、runtime、gateway、runlog、orchestrator、policy、ledger、agent_bridge
  crates/loopd         headless 入口
  src-tauri            薄壳：命令转发、托盘、窗口、Agent 进程打包
agent/                 TS：src/{router,rpc}.ts、src/capabilities/*、src/prompts/*
skills/phone/xhs/*.yaml      内置技能脚本（随包分发，版本化）
src/                   新 UI：pages/{today,account,chat,phone,settings} components/ store/ styles/tokens.css
                       复用 src/lib/stream.ts、src/lib/h264.ts
```

### 3.3 设备层与网关
设备层：
- `Endpoint { kind: Usb|Wifi|Cloud{provider}, serial|addr }`；统一接口 `shell / screencap / ui_dump / tap / swipe / input_text / key / start_app / foreground_app / notifications`。
- 云手机 `ProviderAdapter` 可选能力：`reset_device / rotate_ip / reboot`（未实现则 UI 隐藏）。
- observe：`screencap` + `uiautomator dump --compressed` 并行、带超时；UI 树解析为扁平节点列表（id/text/desc/class/bounds/clickable）。
- 中文输入走 scrcpy 剪贴板粘贴（现有 `Session::paste_text`）；无 mirror 会话时自动拉起低码率会话。
- 环境：出口 IP/城市、时区、App 版本（`dumpsys package`）、关闭小红书自动更新。
- 流：每台一路 scrcpy（max 720、15fps），手机坞/画中画/需要你卡共用；接管时提到 30fps。

网关（脚本步骤、看屏幕兜底、探索时的模型动作都经过这里）：
- **每个动作前**：手机是否被接管（是则拒绝）；当前屏幕是否命中「只能由你」（验证码、滑块、人脸、支付、重新登录 → 冻结该手机并生成 Ask，这组规则是常量，脚本和 UI 都改不了）。
- **提交令牌**：发送回复、发布、关注等不可撤销动作，在脚本里写成 `commit` 步骤（见 §3.4），并声明「提交按钮」识别规则。网关按信任度决定放行：先给我看 → 生成确认项，本条跳过；抽查 20% → 抽中的同上；放心交给它 → 放行。放行时发一次性令牌，只允许点一次命中提交按钮的元素，点完立即断言成功并写进度标记。**没有令牌时点击命中提交按钮的元素一律拒绝**（兜底模型判断错、或被评论内容注入时也发不出去）。
- **每个动作后**：写一条 `run_step`。

### 3.4 技能脚本（声明式 YAML）
```yaml
id: xhs.reply_comments
app: com.xingin.xhs
app_versions: ">=8.50 <8.60"
version: 3
budget: { steps: 400, vision_calls: 10 }
commits:
  reply: { button: { text_any: ["发送"] } }
steps:
  - launch: {}
  - tap: { sel: {id: "…:id/tab_msg"}, intent: "底部「消息」" }
  - wait: { sel: {text: "评论和@"}, timeout: 5s }
  - tap: { sel: {text: "评论和@"}, intent: "顶部「评论和@」" }
  - foreach:                         # 每条评论处理完是一个安全点
      items: { sel: {id: "…:id/comment_item"}, max: 30, until_seen: true }
      key: "{item.user}|{item.text|head:20}"   # 进度标记，保证不重复处理
      checkpoint: true
      do:
        - extract: { into: comment, fields: {user: …, text: …, note: …} }
        - llm: { cap: classify_sensitive, input: "{comment}", into: risk }
        - if: { cond: "risk.sensitive", then: [ { ask: { kind: decide, payload: "{comment}" } }, { skip: {} } ] }
        - llm: { cap: reply, input: "{comment}", into: draft }
        - tap: { sel: …, intent: "这条评论的「回复」" }
        - input: { text: "{draft.text}" }
        - commit:                    # 网关按信任度放行 / 生成确认项
            kind: reply
            payload: "{draft}"
            assert: { sel: {text_contains: "{draft.text|head:8}"} }
atomic: []                           # 发布脚本里把「选素材→填写→发布→校验」标为 atomic
human_only_detect:                   # 追加到常量规则之上，命中即暂停并生成 Ask
  - { text_any: ["重新登录", "账号异常"], kind: verify }
```
- **选择器**：`id / text / text_contains / desc / class + index / 相对锚点`；每步带 `intent`（看屏幕兜底用的自然语言）。
- **执行**：每步「匹配 → 执行 → 断言」，记录 `run_step{截图, 点击坐标, 方式 auto|vision|ai, 原因, 置信度, 引用记忆, 用时, 花费}` → 操作轨迹。
- **看屏幕兜底**：选择器失败或断言不过 → 重试 1 次 → `agent.locate(intent, 截图, UI 树)` 返回节点或坐标 → 经网关执行 → 断言；成功则写一条「待审补丁」（新选择器候选），开发者在调试页一键合入并 `version + 1`。
- **技能生产**：开发者在调试页给目标（如「读取主页粉丝与最近 10 条赞评藏」）→ `agent.explore` 在真机上逐步试走（经网关）并输出 YAML 草稿 → 人工审定，真机复跑 3 次通过后入库。
- **App 版本**：手机上版本超出 `app_versions` 时，该技能每一步都允许兜底并提示「技能需要适配」。

### 3.5 恢复、接管与回放
- **进度标记**：`foreach.key` 与 `commit` 成功都会写 `progress(account, skill, key)`。这是幂等的唯一依据。
- **恢复**：Agent 进程崩溃、App 重启、被接管后交还，都走同一流程——重新 observe → 从脚本开头按导航步骤回到列表页 → `foreach` 跳过已有进度标记的项继续。提交中途中断的，先断言是否已成功再决定，绝不盲目重发。
- **安全点与抢占**：高优先级任务到来时，运行时在下一个 `checkpoint` 后让出；`atomic` 块与提交过程中不可抢占。
- **接管**：用户点「接管」→ 网关立即拒绝该手机的所有自动动作（< 200ms），Run 挂起；交还 → 按恢复流程续跑。
- **失败**：步骤重试 → 兜底 → 失败计数；Run 超出 `budget` 视为失败；同一账号连续 3 次 Run 失败 → 暂停账号 + Ask。
- **回放与诊断**：操作轨迹逐步显示截图、点击位置、方式、原因、花费；「这一步不对」把这一步打包成待审补丁（点错类）或账号记忆（回复类）。

### 3.6 编排
- 每部手机一个 actor（tokio task）+ 优先级队列：需要你 > 发布 > 回评论 > 读数据 > 养号。
- Job（它在做的事，属于账号，cron/间隔/通知触发）→ 到点生成 Run 入队。
- 作息：每手机时区 + 夜间休息；切换账号/App 间隔 2–5 分钟随机；同机发布错开 ≥ 20 分钟，顺延 > 30 分钟通知用户。
- 一机一人设：手机绑定 persona，同人设的多个号用小红书多账号切换。

### 3.7 模型路由与成本
| 能力 | 默认模型档 | 说明 |
|---|---|---|
| locate / extract | 国产 VLM（Qwen-VL / 豆包视觉，带坐标 grounding） | 只在兜底和读数时用 |
| reply / classify_sensitive | DeepSeek / Qwen 文本 | 人设 + 规矩 + 近似示例 |
| caption（发布文案） | Claude Sonnet 5.5 | 质量优先、低频 |
| summary / chat | Claude Sonnet 5.5 | 每日一句话、对话 |
| explore（生成技能脚本） | Claude Opus 5.5 | 开发期低频 |
- 路由表可在设置里改；每次调用写 ledger（tokens、¥），号/天超预算 → 只跑无需模型的日常。
- 成本主要来自回复与文案；看屏幕兜底目标占比 < 15% 的步骤，由脚本优先保证。

### 3.8 记忆与学习
- `memory(account_id, kind=rule|audience|pattern|lesson, source=you|data|loop, text)` + FTS5；人设的性格、底线由同人设的号共享，号之间的数据互不读取。
- 回复时取：全部 rule + FTS 检索到的 lesson/pattern + 最近 N 条确认/修改示例。
- 确认 = 正例；改了 = 修改前后成为示例；不发 + 原因 = 新规矩；「回复不像这个人」= lesson；「点错了 / 不该做这一步」= 技能待审补丁。
- 信任度：每 (账号, 技能) 一级；连续 30 条一致率 ≥ 95% 生成「建议抽查 20%」；出错一次降级。
- 爆了：发布后 2h 内每 10 分钟读该条赞评；速度 > 本号近 20 条中位数 3× → 状态 hot，回评论间隔缩至 10 分钟、优先级上调，敏感评论一律进 Ask。

### 3.9 数据模型（SQLite）
`phone, persona, account, memory(+fts), skill, skill_version, skill_patch, job, run, run_step, progress, commit, ask, draft, content, snapshot, thread, message, ledger, setting`。字段沿用 PLAN.md §2.1，增加：`phone.endpoint/timezone/provider`、`run.status(queued|running|yielded|waiting|done|failed)`、`run.checkpoint`、`commit.kind/payload/status/token`、`draft.status(pending|sent|edited|dropped)`、`ledger.cap/model/tokens/cost_cny`。
UI 只读对象 + 发命令；daemon 每次写库后发 `{type, id}` 事件，前端 Store 按 id 局部刷新。

### 3.10 UI（MVP 范围）
- 框架：自绘标题栏、Rail（今天·账号·对话·手机·设置）、右侧手机坞、托盘角标、深/浅主题、Ctrl J/Esc/回车。
- **今天**：一句话总结、需要你（验证码/登录失效→接管；确认流合并卡，回车发送并跳下一条、可改字）、账号列表（数字+7 天走势+状态）、刚刚处理完。
- **账号**：概况（此刻画面、今天做了什么）· 内容（最近比平时、接下来要发、拖素材发一条）· 它在做的事（时间、成功率、信任度阶梯）· 人设与记忆（可删）。
- **手机**：日程（5 条时间线、使用率、空闲）· 设备（画面、接管、重启、出口 IP/城市、App 版本；云手机才显示新机/换 IP）。
- **画中画 + 接管/交还**、**操作轨迹抽屉**（每步截图、方式「自动 / 看屏幕」、「这一步不对」）。
- **对话**（简化）：与 Loop 单线对话 + 「聊聊再定」带入引用。
- **设置**：模型 Key 与路由、预算、用量、主题。**首次使用**：添加手机 → 在手机上登录小红书 → 填人设与目标。
- 开发者页（隐藏入口）：旧网格墙、手机调试（observe/单步）、技能探索与脚本审定、待审补丁合入。

## 四、主要风险与对策
| 风险 | 对策 |
|---|---|
| 小红书检测 adb/开发者模式/UI dump | W0 先测：开发者模式 + 周期性 uiautomator dump 下长期登录是否被限流；备选为只截图 + 视觉模型（牺牲成本） |
| `uiautomator dump` 慢或在动画页失败 | 超时重试 + 静止检测；必要时引入设备端常驻无障碍服务 |
| App 改版导致脚本失效 | 关闭自动更新；看屏幕兜底 + 待审补丁；`app_versions` 超范围时提示适配 |
| 模型被评论内容注入、误操作 | 提交令牌 + 提交按钮拦截 + 只能由你常量检测，都在 Rust 网关；评论文本在提示里标为不可信数据 |
| 一人工期 | 严格单平台；UI 分周交付；脚本由 explore 起草 |
| 模型成本 | 脚本优先；视觉只在兜底与读数；号/天预算熔断 |
| 平台规则/封号 | 作息、错开、一机一人设、默认「先给我看」；定位为运营自有账号 |
