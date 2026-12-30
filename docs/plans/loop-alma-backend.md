# 用 Alma 全量替换 LOOP 后端，沿用现有交互

决策稿 · 2026-12-28 · LOOP v0.2.55（d7aeb16）· Alma v0.4.3172（d531f02）

**建议把 LOOP 做成 Alma 的独立客户端。** React 19、Vite、Tauri 2 和空间 SDK 继续交付 LOOP 界面。随包运行一套 LOOP 专属的 Alma Server，承接所有通用 Agent 能力。围绕它新建一个独立运行的 Rust 宿主，负责翻译现有 UI 契约、保存运营事实、控制设备和执行授权。开发和发布都直接消费固定版本的上游源码，产品代码放在 LOOP 仓库。

**替换完成的标准**是删除旧 Agent、手机推理循环、Core 工作进程、旧任务数据库运行时依赖和旧服务启动项后，所有现有用户路径仍可独立完成。可以复用驱动、协议、算法、规则、脚本、评测样本和授权过的用户数据。Alma 原版单独部署只能覆盖其中一部分。若把“全量”同时限定为只运行原版 Alma、禁止开发业务扩展，则现有多机投屏、设备接管、SMA、账号运营与发布核验缺少执行方。

范围覆盖桌面、手机客户端背后的服务、CLI/MCP、仓内中继与进化回流。账户中心、积分结算、云手机供应商、社交平台属于外部系统，按现有服务契约接入。新开发的业务扩展只处理领域事实和确定性执行，所有需要模型选择下一步的流程都由 Alma 驱动。

## 1. 为什么接在这里

| 实际边界 | 设计影响 |
| --- | --- |
| Alma 桌面是 Go + Mygo，移动端是 SwiftUI 和 Compose。真正可单独启动的是服务端。官方桌面包默认以 Go 服务占用客户端端口，按需交给同版本 Node 子进程。 | 发行包复现该拓扑。LOOP 只连接这个对外的回环端口，避开 Go 与 Node 的内部桥接。上游继续把路由从 Node 迁到 Go 时，客户端适配面最小。 |
| 上游生成的路由清单统计 854 条路由，其中 830 HTTP、24 WS，755 条被其契约测试声明覆盖。清单从 Node 源码生成。 | 用作差异索引。以实际 Go + Node 组合的请求响应、事件录制和失败行为作为升级依据。 |
| LOOP 有 336 个桌面注册项，含平台条件项。远端分发表有 174 项，其中 Allow 124、Confirm 44、Deny 6。两表重合 169 项，合计 341 个唯一命令。 | 每项均需归属和验收。另有手机壳 5 个本地命令、事件、动态子操作、Tauri 插件、视频和控制流、CLI、后台触发。 |
| 当前 Tauri 宿主打开 loop.db、启动 Core、交互模型、设备、待办和唤醒。手机 engine/ 有独立的推理与反馈协议。 | 替换 agent/ 之后手机任务、日程与运营仍会依赖旧后端，因此把它们纳入同一退役计划。 |

[逐命令迁移表](loop-alma-commands.csv) 由当前注册表抽取。源行、平台与远端级别是现状，阶段和主责是设计分配。桌面列留空表示该名称只经 dispatch 表登记，包括 loop_chat_upload、loop_exchange_mobile 和三个 RTC 命令。表中“全平台”表示桌面注册项无平台条件。src 栏给出非 mock 的首个同名字面量，空白项仍需检查动态调用和外部调用。未登记项按原远端规则拒绝。表内阶段统计用于验收分工，无法代表实现工作量。

本地依据见 [注册表](../../src-tauri/src/lib.rs#L314)、[远端分发与校验](../../src-tauri/src/dispatch.rs#L874)、[手机壳](../../mobile/src-tauri/src/lib.rs#L219)、[架构](../../doc/ARCHITECTURE.md)、[手机协议](../../engine/src/shared/protocol.ts)。

## 2. 目标进程与代码归属

~~~mermaid
flowchart TB
  UI[LOOP React / spaces] --> Shell[Tauri 窗口与系统插件]
  Mobile[LOOP 移动端] --> Relay[配对中继与加密通道]
  Shell -->|私有 IPC| Host[新 LOOP Host]
  Relay -->|已验证身份| Host
  CLI[CLI / IDE MCP] -->|本机授权 IPC| Host
  Host -->|REST + WS| Alma[Alma Server · Go 入口 + Node 子进程]
  Alma -->|受限 MCP| Tools[Host 业务工具入口]
  Tools --> Domain[账号 / 工作单 / 排程 / 审批 / 回执]
  Host --> Domain
  Domain --> Worker[设备 / SMA / 浏览器执行器]
  Worker -->|视频与控制专线| Shell
  Alma --> AlmaDB[(Alma 专属数据目录)]
  Domain --> LDB[(运营业务库与证据文件)]
  Alma -->|受管模型调用| Meter[用量与模型访问代理]
  Meter --> Providers[官方网关 / 自带供应商]
~~~

建议目录为本仓库新增路径。Host、工具入口、业务模块和模型访问代理先编入一个 Rust 可执行文件，按模块隔离。手机驱动和浏览器会话按生命周期隔离，长任务可以在窗口关闭后继续。只有 Alma 负责通用对话、模型推理、工具选择、上下文压缩、子任务推理和通用插件运行。

依赖方向由构建检查约束。只有 alma-client 可以引用上游地址和报文。产品页面只引用 LOOP 契约。业务模块可以请求 Alma 执行一次工作，不能再自建模型工具循环。通用 Skills、MCP 和 Hooks 是注入业务能力的首选，必须在模型退出后继续工作的设备锁、回执、排程和视频流归 Host。这样每次升级的主要工作集中在一个客户端和一套打包流水线。

| 位置 | 改造内容 | 完成后可退役 |
| --- | --- | --- |
| src/、spaces/、mobile/ | 保留布局、组件、路由、草稿、卡片、空间清单和前端 SDK。改客户端能力判断与少数绑定旧引擎的设置。 | UI 对 pi、ai-sdk、旧手机引擎的硬编码 |
| src-tauri/ | 新建仅含原生窗口、托盘、拖放、原生渲染、系统对话框、更新和 Host 监管的壳。对桌面命令生成薄转发器。 | 旧 engine.rs、core_worker.rs、wake_run.rs 中的旧编排，所有直接读写旧业务库的命令实现 |
| crates/alma-client/ | 封装健康探测、线程、模型、附件、WS、handoff、错误和版本能力，保存上游报文样例与解码测试。 | 散落在各调用方的旧模型客户端 |
| crates/loop-host/、crates/loop-domain/ | 新 Host 持有实例锁、用户来源和权限、会话映射、业务事务、任务租约、审计、结算、事件投递与工具入口。 | loop-core 的 worker、IPC、旧 Agent RPC、旧数据库运行时和原任务编排器 |
| crates/loop-executor/、sma-mcp/ | 复用 ADB、scrcpy、WebRTC、原生视频、选择器、执行规则和已审核脚本。新执行器接收经过校验的有限动作，返回现场证据。 | engine/ 的模型规划循环、旧 engine_host 与旧执行二进制 |
| crates/loopd/、云端服务 | CLI 与 IDE 作为新 Host 客户端。无界面时启动同一 Host。重建兼容的中继和回流接收服务，旧客户端分批迁移。 | CLI 独立启动的旧编排器、旧云端部署 |
| integrations/alma/ | 版本锁、构建清单、协议样本、受测版本矩阵、必要的上游补丁及其移除条件。 | 合并上游代码到产品分支的维护工作 |

**数据权属**。Alma 是通用线程、原始消息、供应商模型目录、通用扩展运行状态的唯一写入方。Host 是业务账号、人设、设备、计划、发布、批准、业务记忆和费用明细的唯一写入方。两边以映射表和可重放事件关联。UI 派生缓存可重建。业务进程只经服务 API 访问 Alma 数据。系统凭据库托管登录令牌和模型密钥。运行实例按 LOOP 用户及数据根隔离，桌面和 CLI 争用同一把实例锁。

## 3. 先保住交互契约

保留 [transport.ts](../../src/loop/transport.ts)、[api.ts](../../src/loop/api.ts)、[chatStore.ts](../../src/loop/pages/chatStore.ts)、[手机事件恢复](../../src/mobile/live.ts) 和 [spaces/sdk.ts](../../spaces/sdk.ts) 作为客户端边界。迁移从 Tauri 命令实现下手。桌面继续 invoke/listen，手机继续 remote_call。新的私有 IPC 在内部携带 requestId、协议版本、命令、参数及由入口验证的调用者身份。原生插件和高频媒体独立处理。

1. 把注册表、参数、返回类型、错误码、事件、远端级别与子操作形成版本化契约。对 loop_browser.action.op、loop_exchange、creative_items、loop_cycle_act 等继续拆分。桌面扁平参数与远端包装参数分别测试。loop_rpc 不能继承桌面权限转发远端请求。
2. 将 getTransport() === tauriTransport 改为来自宿主的能力查询，先覆盖 api.ts 的 desktopSetting、Phones、Management、Settings、SmaEnv。用新 Transport 直接替换对象会隐藏设置和诊断入口。src/main.tsx 的草稿调用和 src/lib/api.ts 的设备命令也要登记。
3. General、Mcp、Hooks 改用实际能力和版本状态，移除旧 pi / AI SDK 切换。PhoneEngineCard 将外部路由文件转换为受管的手机用途配置，保留供应商、模型、截图和 UI 树授权。旧客户端调用退役开关得到明确的升级提示。设置页展示 LOOP 版本、Alma 版本、运行状态及失败后的恢复入口。
4. 业务事件先提交再推送。以原 loop://changed 驱动快照失效，以 loop://errand、computer-task、approval、transfer 等更新具体卡片。跨屏断线恢复时按事件游标补拉，遇到游标过期重新读取业务快照。窗口切换、返回、取消和失败均保留对象、筛选、草稿和任务位置。

Alma 调用电脑任务时必须经过 thread-bound loop_computer_start MCP。LOOP Host 从受认证的本机环境注入当前 threadId，拒绝模型在工具参数中提供或覆盖 threadId，再由 Host 校验话题状态、并发任务和工作目录策略后创建 computer_task。停止与查询沿用同一线程绑定。Codex app-server 仍是当前电脑执行器，替换执行器前不得绕过这层业务状态机。

电脑任务的 packaged Alma 回归必须在同一份 LOOP settings 中同时保留 computer route 与 chat route。覆盖 settings 只写 chat 会让 Host 在 MCP 已返回“启动”后因缺少电脑模型而无法创建 computer_task，这种结果应归类为测试夹具配置错误，不得作为 Alma MCP 或执行器失败证据。

Alma Task 子 Agent 已有 packaged roundtrip 与 LOOP Host acceptance，证明 Task/TaskOutput 能在产品入口完成并持久化 tool part。Task 的 stop、resume、restart recovery 仍需独立生命周期验收，不能从一次 completed roundtrip 推断长期子 Agent 已可恢复。

当前 Alma v0.4.3172 没有独立的 Task stop HTTP API。LOOP 的停止语义绑定父 thread generation：Client::generate 收到 cancellation token 后向 Alma WebSocket 发送 stop_generation，等待 generation_stopped，再把本地回合和相关业务任务标为 stopped。TaskOutput 继续读取 Alma 已持久化的 Task part。后续若上游提供 Task resume/stop contract，再在适配层增加显式生命周期映射。

### 3.1 对话协议映射

| LOOP 入口 | Alma 服务 | 适配责任 |
| --- | --- | --- |
| loop_threads、loop_new_thread、loop_messages | GET /api/threads?fields=list、POST /api/threads、GET /api/threads/:id、GET /api/threads/:id/turns | 提供创建所需 title，处理历史分页、用户可见分支和消息 ID。内部手机线程与后台任务从用户列表过滤。 |
| 项目、合并、删除 | /api/workspaces、/api/threads/:id | LOOP 项目可能只是逻辑分组。以映射保存项目与引用，只有需要实际目录的项目才建工作区。合并用来源线程清单和合并视图，续聊注入经权限过滤的摘要。删除要同步处理引用和在途任务。 |
| loop_chat、loop_chat_upload | /api/attachments/file、image、chunk 及 chunk/finish，WS /ws/threads 的 generate_response | 保留 @手机、@账号、/技能、附件、语音时间、思考档位、项目上下文。先校验文件并完成暂存。保留视频抽帧、PDF、文档读取能力。 |
| loop_chat_inflight、chat-start、chat-delta | generating_snapshot、thread_generating、message_added、message_delta、message_updated | 以流代次与序号合并，输出原来的 key、threadId、seq、delta、reset、step 等。 |
| loop_chat_stop、chat-done | stop_generation、generation_completed、generation_stopped、generation_error，必要时查询 /api/threads/:threadId/run-status | 处理请求级 error、断线与工具中间消息。终态核实并可重新读取消息后才完成原 Promise。 |
| 工具批准、用户提问 | /api/handoff/tool-approvals、/api/handoff/user-questions，及各自 /ws/handoff/ 路径 | 启动时探测 GET/POST 与 WS。原生工具批准、提问和业务提交各自绑定请求 ID。 |
| 任务结束回原话题 | POST /api/threads/:threadId/notify，必要时另开受预算约束的模型回合 | 通知写纯文本。线程忙时处理 409，优先以业务卡片展示结果。确需推理才发起新回合。 |
| loop_chat_modes、loop_resolve_goal、loop_chat_undo | /api/threads/:id/goal 与当前回合工具范围，另接业务变更记录 | 区分持续目标、账号目标建议和业务撤销。fullAccess 只能在当前来源获准的工具范围内生效。撤销人设或记忆时检查版本冲突，避免覆盖后续编辑。 |
| 模型、扩展、用量 | /api/providers、/api/models、/api/settings、/api/skills、/api/mcp-servers、/api/mcp-client/tools、/api/plugins、/api/hooks、/api/usage/stats | 按用途、协议、工具开关、风险等级和消息来源映射，测试每个接口的独立返回结构。 |

**一次发送的完整流程**

1. 在读历史前识别当前账号。多账号汇总离开单账号私有线程。保留今天、新话题和账号切换的现有选择行为。输入能明确归属某个手机追问时直接交给该任务。带 askId 的问题必须经 loop_decide 关联，问答内容本身不能授予提交权限。[当前发送逻辑](../../src-tauri/src/loop_cmds.rs#L1554) · [待办决策](../../crates/loop-core/src/phone_task/decision.rs#L139)
2. 分配稳定的本地 turnId，保存 streamKey、用户、线程、账号、授权上下文和附件句柄。对新会话先建 Alma 线程并持久化映射。每个线程串行接收普通发送，显式追加才使用 steer_generation。Alma 会把忙时普通消息并入进行中的回合，必须防止自动唤醒与用户消息争用。
3. 通过 WS 发送 userMessage、userMessageMetadata.optimisticId、reasoningEffort、tools 和 enabledMCPServerIds。以同一个 optimisticId 查回用户消息并触发 chat-start。上游对普通消息的去重窗口为 30 分钟，编辑、重生成另算。遇到超时先读取已存消息和任务记录，未知状态留待核实。
4. 以 threadId、messageId、streamEpoch、seq 合并增量，区分 UI 消息 ID 和存储 ID。缺帧先缓冲，再用 GET 线程快照中的 streamEpoch、streamSeq 对齐。旧快照不能覆盖新写入，删除与分支切换单独处理。一个回合可产生多个助手消息，按回合重新编排成 LOOP 可见序列。给手机输出独立单调递增的 seq，重建时发 reset 和快照。
5. 用任务记录和结构化工具结果还原 MessageView.action、widget、changes、steps、撤销及证据。用业务 ID 关联卡片，禁止从自由文本推断“已发布”。原 loop_chat 调用最终返回 threadId、messageId、text、action 等字段。异常也须清掉 pending，chat-done 仅发一次。
6. 用户点停止时先撤销本轮工具权限和后续唤醒，向 Alma 停止生成，取消该话题关联的流程、手机和电脑运行，浏览器任务遵循原独立控制。等待执行器确认停止或进入待核实，再释放租约。停止模型与停止设备分别有回执。[现有停止语义](../../src-tauri/src/loop_cmds.rs#L1481)

**并发约束**。Host 接受发言后先记入本地请求表，释放会话锁再等待 Alma。MCP 回调、批准、停止和 WS 消费使用独立处理队列。若发送处理函数持锁等待整轮结束，模型调用回到同一 Host 时会形成死锁。业务写入和待投递事件在一个事务中提交，消费端以事件 ID 去重。原生批准、业务确认和运行终态都可通过查询恢复。

## 4. 全量替换中最难的几条路径

### 4.1 手机、SMA 和跨端审批

以“选中某账号，查最近作品，起草一条回复，确认后发送”为首个端到端样例。用户在原话题看见目标账号、设备、原评论、草稿与证据。只编辑或确认一次。目标变化时旧确认失效，留在同一张卡片核对。

1. 主对话用 Alma 的工具选择能力，通过业务 MCP 提交结构化意图。Host 按已选账号、设备、应用、动作范围、内容版本和 requestId 创建工作单，立即返回 runId。工具只负责查询、提出意图、查看进度和请求停止。批准、提交、接管与授权变更走独立的交互通道。旧 IDE 接口由独立适配器提供，继续校验调用主体与待批动作。
2. Host 先按共享 SMA 注册表进行确定性匹配。命中时执行原参数、互斥、授权、版本及环境预检，调用已审核的脚本。停用、缺环境、参数不符按原规则展示处理入口。沿用 sma_search、sma_describe、sma_run、sma_progress、sma_cancel、sma_result 的责任划分。插件启用、人工授权和排程审核状态需要迁移。[SMA 接入规范](../../doc/SMA_INTEGRATION.md#官方插件)
3. 未命中且允许通用手机操作时，Host 为 runId 创建内部 Alma 线程并选择手机用途模型，注入任务规则、经授权的观察、有限工具和成功判据。由 Alma 执行观察、决策、工具调用和复核循环。Rust 执行器提供观察、等待、定位、预检、受限动作和结果取证。每次写动作先验证租约代次、设备、前台应用、账号、页面版本、弹窗、人工接管、剩余预算及共享范围。持久化检查点供重启后重观测。
4. 屏幕或 UI 树按用户授权在进入 Alma 前裁剪。手机运行使用独立数据范围，关闭全局自动记忆提取、检索和无关辅助模型路径。若无法逐线程限制自动分析、模型替换、附件持久化和工具集合，手机任务用独立 Alma 实例并限制进程能力。推理模型故障不能把屏幕数据交给未经批准的供应商。
5. 进入提交步骤时，Host 落库待确认动作、内容摘要、目标、证据、版本与有效期，释放当前推理等待，向各屏发送同一张卡。以交互来源的决策原子领取该动作，重读现场，消费一次性许可再执行。双击、两端同时答复、超时重连都返回当前状态。改文案时绑定新内容并重做预检。拒绝或过期终止该动作。提交后断线保留“待核实”，通过用户核查或平台回执结束，禁止自动重放。
6. 终态依据设备执行器的业务证据。生成结束只说明模型回合已结束。对部分采集保留原始行、缺失范围和失败原因。落库后由事件队列同步话题、今天、账号页和任务记录。接管前立即使自动化租约失效，交还后重新观察。

**上下文和权限的传递**。优先以 Streamable HTTP 注册专用 MCP，由 Host 监管。Alma 当前可带 x-session-id，子代理可使用独立会话 ID，配置也能覆盖该头。该值仅用于关联。用独立进程身份或受保护的本机通道认证调用，再与活动线程、操作范围和租约绑定。对丢失、冲突、跨账号、子代理越权一律拒绝。验证同一 MCP 服务被多个线程并发调用的情况。若通用 MCP 无法可靠绑定调用者，改用按执行实例隔离的本机工具代理。模型看不到批准凭据。显式选工具之外还要测试技能要求的工具、内置工具和其他入口；受限线程禁用通用 shell、任意文件读写、通用电脑控制及其他可绕过执行器的能力，执行端再次强制校验。

**旧实现的用法**。先用 [loopd loop-mcp](../../crates/loopd/src/loop_mcp.rs#L130) 做只读接口验证。旧进程保留为隔离对照组。新执行器以 [协议](../../engine/src/shared/protocol.ts) 的 device.observe、device.waitUntil、device.prepareTap、device.act、assistance、pending、run.finished 为行为样本，并迁移治理规则、选择器、教学、知识、验证队列、反馈与轨迹。迁移期若改协议，按仓库要求同步改两侧并补测试。最终安装包移除 loop-agent 和 loop-engine，禁止新执行路径转调旧 loop_run 实现。

### 4.2 账号、模型、记忆和计费

- LOOP 登录用户、社媒运营账号、浏览器身份和 Alma 供应商账号分配不同 ID。保留注册、登录、刷新、充值、账单和退出恢复自备密钥的流程。官方积分由账户中心结算。将模型的用途、协议、价格币种、供应商和模型 ID 做显式映射，保留 chat、phone、computer、reply、caption、locate 和 SMA 各用途。手机共享授权与实际供应商地址和模型绑定。[账户协议](../../doc/ACCOUNT.md)
- 所有受预算约束的模型请求经本机用量代理执行预留、并发额度检查、完结清算和失败对账。通用工具分析、标题、记忆、重试、后台任务也要计入。用上游请求 ID 和本地调用 ID 去重，实扣、估算、价格缺失分开呈现。仅靠 generation_completed 的 usage 会漏掉辅助请求。逐供应商验证代理兼容性，无法计量的 OAuth 或外部 Agent 执行路径独立验证后开放。
- 通用个人记忆可使用 Alma memories。账号私有、项目、资料、有效期、版本、待确认和可撤销变更由业务库维护。默认关掉跨范围自动摘要与检索，显式按登录用户、账号和项目取回允许内容。多账号汇总仅装载授权的汇总指标。自动选择技能、搜索与附件也要做跨账号测试。脚本、YAML、插件、Hooks 和工具权限按实际动作迁移，禁用状态、既有拒绝和较窄权限优先。[账号记忆](../../doc/ACCOUNT_MEMORY.md)

### 4.3 业务调度、空间、电脑与浏览器

- 每项任务只允许一个调度者。普通对话提醒可交给 Alma /api/cron/jobs。涉及设备、账号、发布的日程由新业务调度器独占，按账号时区和原计划生成唯一执行记录，事务推进下次触发点。到期调用同一个工作单入口。覆盖休眠唤醒、夏令时、随机偏移、错过窗口、暂停、取消和历史 job.mcp_call 三种形态。定时发布和立即发布共用授权、去重和回执。
- 今日视图、运营、分发、创意、业务空间按原 SDK 生成读模型。保留评论草稿、素材、指标来源、作品、排程、多人设、飞书收件、研究与复盘数据。手机与浏览器统计按账号、平台、来源、时间分别记录。AI 生成的材料通过受控工具写入草稿，用户确认后才进入发布。
- 电脑任务以 Alma 的 Agent、工具和提问能力驱动，补齐本地宿主对窗口、输入、剪贴板及原生助手的支持。浏览器运营任务保留独立 Chrome/Edge 环境、账户绑定、代理策略、人工登录和网页发布核验。专门测试会依赖 Alma 原生窗口的 IAB、电脑操作、授权和插件 UI。缺少窗口时用 LOOP 原生宿主或受限浏览器 MCP 提供相应功能。浏览器发布结果不明时留在原渠道核实。[浏览器路径](../../doc/BROWSER.md)
- [视频](../../src/lib/stream.ts#L47)和[控制](../../src/lib/api.ts#L85)仍使用专线。迁移 server_config、/video/:serial、/control、令牌轮换、重连、关键帧、WebCodecs、原生镜像、同步控制和 RTC。服务进程重启时使客户端缓存的端口和凭据失效，拒绝过期队列输入，防止恢复后误触。

### 4.4 手机客户端、中继、云侧和无界面调用

沿用现有配对协议和手机前端，按原配对密钥、撤销、重连、files_only、敏感操作证明、主机文件路径过滤和 RTC 规则重建服务入口。先兼容已安装客户端，再发布支持新能力协商的手机壳。严格复现 174 项分发表，另验各命令内的权限校验。例如 loop_chat 允许远端调用，但 files 限电脑本地，移动附件走 loop_chat_upload。loop_chat_stop 当前未在远端表登记，不能因为接上新后端就扩大权限。所有事件按调用者过滤，手机只看自己有权访问的数据。[手机协议](../../doc/MOBILE.md) · [远端实现](../../src-tauri/src/relay_link.rs#L637)

用兼容服务分批切换 loop-relay 和 cloud/。先用协议录制验证旧客户端配对、断线、吊销、推送、文件传输，以及进化回流的授权档位、匿名分区、汇总、安装回执、发布、验签和撤回。迁移注册表、信任关系和已发布包索引，签发密钥保留在服务端。Alma 的手机中继和个人同步只在独立兼容验证后考虑使用。CLI、IDE、自动化和桌面共用同一 Host 的设备租约与账本。[进化回流服务](../../cloud/README.md)

## 5. 存量用户迁移和回退

1. **盘点并冻结。** 识别实际 LOOP_DB 或应用目录 loop.db、历史 workspace.db 导入状态、settings.json、密钥引用、配对、外部路由、附件、技能、浏览器资料、exchange、诊断、轨迹、知识库和手机端缓存。旧库先复制并在副本上跑历史迁移。切换时获取独占锁、暂停调度与外发、排空可结束任务，使用 SQLite 一致性备份并记录资源清单。进行中的提交逐条转待核实。
2. **构造新数据代。** 用稳定映射表记录源库、源 ID、目标 ID、对象类型、版本与摘要。保留 LOOP 对外的 threadId、messageId、askId、runId 等，确保历史链接、卡片和草稿可用。先导入账号与资源，再导工作区、线程、消息、卡片、业务记录、排程与授权。对归属不明的历史项保留可读证据并暂停写动作。
3. **验证 Alma 导入能力。** 先在空实例用 GET /api/data/export 生成目标格式样本，转换为 POST /api/data/import 所需的 data 对象。按完整线程分批，校验消息父子、顺序、时间、附件及搜索结果。上游导入遇到已有非空线程会跳过消息，单条消息插入失败还可能留下半个线程。失败时从干净快照重建该批，逐条回读后才记成功。超过接口体积上限的单个线程先迁附件，再验证分段归档与按原 ID 连续展示。导入完成重启服务并重建缓存。[导入实现](https://github.com/yetone/alma/blob/v0.4.3172/server-go/internal/dataimport/dataimport.go#L635)
4. **核账和切换。** 同一快照重复导入两次，比较每个对象 ID、正文摘要、计数、外键、权限、附件可打开率、下次执行时间、未决动作和费用。按账号抽查 UI。锁内复核增量，原子切换运行时与数据代指针，启动唯一调度者。对照期只回放录制结果，真实动作单一写入。
5. **回退。** 新版本首次启动与升级都在独立副本进行。开放写入前可一起恢复上一套二进制、配置、数据与外部资源索引。开放写入后保留新代和独立的外部动作回执，冻结旧任务执行，先做增量反向投影、对账和重放演练。遇到无法降级的存储格式时进入只读恢复并修复前进。禁止拿旧快照直接恢复调度或让旧程序强开新库。

## 6. 持续同步 Alma 的发布机制

**生产按正式标签和不可变提交构建，main 持续预检。** 本次核对中，源码标签 v0.4.3172 对应 d531f02。首次读取的 main 为 3b70e59，package.json 同为 0.4.3172，已领先标签 6 个提交、25 个文件有差异。第二次查询 main 已到 fb6ff5d。版本字符串不能单独确定兼容性。独立发布仓库同版的 alma-server 压缩包只有 Linux x64 与 arm64，而 LOOP 发行矩阵包含 macOS 双架构及 Windows x64、arm64。桌面端应从锁定源码按目标平台构建。[源码差异](https://github.com/yetone/alma/compare/v0.4.3172...3b70e59f0029c64330e12b9244cd77e3baf98f9a) · [发布资产](https://github.com/yetone/alma-releases/releases/tag/v0.4.3172) · [LOOP 发行矩阵](../../.github/workflows/release.yml#L77)

### 构建与部署

- 在 integrations/alma/lock.json 记录源码地址、tag、解析后的提交、源码摘要、依赖锁摘要、工具链、协议样本版本、补丁摘要和各平台产物摘要。CI 在独立临时目录拉取指定提交，使用上游自己的 pnpm 锁和 Go 模块。按这个版本用 pnpm 10.14.0、Node 22+，Go 版本按模块要求锁定。分别运行 pnpm install --frozen-lockfile、pnpm build:server，以及 server-go 下的 go build ./cmd/alma-server，正式包复用上游打包逻辑的版本注入、平台参数、worker、资源和原生模块清单。
- 每个目标平台打包匹配的 Go 入口、Node、server.mjs、worker、better-sqlite3、node-pty 和所需辅助程序。Windows arm64 优先做原生依赖与真机验证。更新 Tauri resources、externalBin、开发入口、CI、冒烟检查、签名、公证和卸载。LOOP 版本独立维护，旧子包移除时同步修正 bump-version.sh、release.yml 和打包检查。保留 Alma MIT 声明，逐项核对所分发的第三方许可及本仓 GPLv3 发布义务。[上游打包](https://github.com/yetone/alma/blob/v0.4.3172/desktop-native/cmd/almapack/gs1_goserver.go) · [Node 构建](https://github.com/yetone/alma/blob/v0.4.3172/scripts/build-server.ts) · [许可证](https://github.com/yetone/alma/blob/v0.4.3172/LICENSE)
- Host 以固定程序路径显式传入 ALMA_NODE_BIN、ALMA_NODE_SERVER、ALMA_PORT、ALMA_DATA_DIR、ALMA_RESOURCES_PATH、ALMA_APP_PATH、ALMA_TOOL_APPROVAL=ask。用独立凭据命名空间。监测实际绑定端口、子进程归属及 /api/health 的版本、设备身份，再连接 WS 和探测必需能力。默认端口占用时服务可能顺延，不能仅凭端口或健康响应接入已有实例。托盘期间维持服务，明确退出后清理所属进程组。
- ALMA_DATA_DIR 只覆盖部分存储。MCP 与个人技能会访问 ~/.config/alma，另有 ~/.agents、~/.claude 等发现路径。采用进程级独立配置根及文件访问隔离，覆盖 Go、Node、子进程、日志、锁和凭据。逐平台验证与原版 Alma 共存、启停和卸载。若系统无法可靠隔离，优先向上游贡献可配置根目录。必要时只在构建阶段应用有独立测试的路径补丁。[MCP 配置](https://github.com/yetone/alma/blob/v0.4.3172/electron/mcp-client.ts#L328) · [技能发现](https://github.com/yetone/alma/blob/v0.4.3172/electron/skills/skillsManager.ts#L193)
- 当前 headless 回环服务含可写的本地接口，单设随机端口或前置代理仍可能留下直连路径。首选在受限网络环境中仅允许 Host 与所属运行时访问服务端口，包括 Node 私有端口。若平台欠缺可用隔离，向上游贡献可选的本地客户端认证，覆盖 REST、WS 握手、子服务和原生助手。落地前维护最小构建补丁并验证独立本机客户端不能改设置、批准动作或读取私有数据。手机和 WebView 始终只访问 LOOP 授权过的能力。[本地交互端点](https://github.com/yetone/alma/blob/v0.4.3172/electron/server.ts#L7615)

### 升级流水线

| 触发 | 自动执行 | 放行依据 |
| --- | --- | --- |
| 定时跟踪源码 main | 在独立环境构建候选，对比完整文件差异、Go 路由归属、Node 入口、共享类型、审批、技能、MCP、数据迁移、依赖与打包脚本。 | 生成兼容报告，失败保留最小复现和首个异常提交。 |
| 正式 release 与源码 tag 到齐 | 校验源码标签与提交，自动开升级 PR，更新版本锁、变更清单和兼容矩阵。遇到同名标签移动或来源不匹配时阻止替换。 | 应用补丁逐条检查，能上游化的优先上游化。升级差异通常只落在 alma-client、打包层及测试。 |
| 每个候选 | 执行上游相关 Go 与 Node 测试，录制并回放真实服务契约。检查 WS 乱序、停止、审批、MCP、模型计量、旧库导入，并跨两个相邻版本做升级与回退。 | 必须使用实际打包的 Go + Node 组合。Node 单独运行用于定位两种实现差异。 |
| 发布 | 四个桌面目标签名构建，双移动端兼容验证，内部、试点、全量逐级放行。生产用户通过 LOOP 签名更新整套兼容版本。 | 升级期间冻结新副作用。数据不一致、越权、重复提交或设备接管失效立即停止放量。保留上一兼容组合和恢复日志。 |

用 sidecar 模式运行，清理独立自更新启动变量并显式关闭内部自动更新。上游客户端新增 UI、私有协议变更和业务动作语义变化需要 LOOP 单独适配。目标是每个版本都有自动兼容结论，已验证版本自动进入发布流程。每版投产时间取决于兼容测试结果。[上游更新实现](https://github.com/yetone/alma/blob/v0.4.3172/electron/headless/self-update.ts#L595)

## 7. 实施顺序与验收

阶段按依赖顺序安排。第一轮先垂直穿透最难的链路，随后再扩展命令覆盖。每一阶段在隔离数据根交付可运行版本。迁移脚本和兼容测试随各阶段一同开发。

| 阶段 | 范围 | 通过条件 |
| --- | --- | --- |
| P0 可行性验证 | 固定上游版本，启动一个专属实例，接一个真实 LOOP 话题、一个只读手机工具、一次模拟批准与一次跨提交升级。 | 原 UI 输入到流式回复，工具按正确账号取到真机证据，断线能恢复，拒绝后无动作。两个并发会话不会串号。原版 Alma 同机配置无变化。以标签与后续 main 快照实际跑一次兼容流程。 |
| P1 壳与网关，17 项 | 起停、IPC、能力握手、原生窗口、托盘、更新。 | 端口冲突、子进程崩溃、CLI 抢锁、离线和双开路径可恢复。 |
| P2 对话与数据，62 项 | 历史、项目、模型、账号、账单、资料与记忆。 | 长对话、附件、停止、切换页面、重启、账号隔离、费用与历史回读对齐。 |
| P3 工具与工作单，50 项 | Skills、插件、MCP、Hooks、电脑、批准、计划和撤销。 | 允许、拒绝、过期、并发回答和工具异常均能收敛，未获授权时动作数为零。 |
| P4 设备与执行，113 项 | Android、SMA、手机专用线程、媒体、教学、云机、文件、知识与回流。 | 对照原真机任务集逐行复核，双机并发、掉线、接管、弹窗、限额和结果未知全部覆盖，关掉旧手机引擎仍能完成。 |
| P5 运营，86 项 | 空间、账号、日程、发布、浏览器、创意与诊断。 | 从今天进入异常详情，查看证据后回到原筛选。跨时区、休眠、重复唤醒、换绑、草稿修订和浏览器核实无重复动作。 |
| P6 远端，13 项 | 配对、RTC，另对全部 174 个远端登记项、手机本地命令和兼容中继做回归。 | 已配对旧客户端和新客户端可用，撤销实时生效，手机中途进话题能补齐进度，双端确认只执行一次。 |
| P7 完整切换 | 迁移、反向投影演练、删除旧依赖、安装包审计、同步演练。 | 空机器安装与旧版本原地升级通过。卸掉旧二进制并禁止访问旧库仍通过全套验收。用下一 Alma 版本重跑并成功回退。 |

**上线判据**。341 个命令均有合约结果或明确的退役响应，所有动态子操作和事件有回放用例。无未解释数据差异、无跨账号泄漏、无重复外部提交。按旧版同设备、同模型和同任务集比较首字延迟、任务成功率、证据完整率、接管响应、投屏帧率、费用与连续运行稳定性，先固定基线，再判定回归。用真实桌面与手机客户端按 UI_SPEC §0、§22、§11 验证主路径、失败、返回、深浅色和首屏。全量切换前执行已有的七天无人值守场景。外部写操作使用受控测试环境和批准的测试账号。

### 核查范围与源码索引

本稿完成源码和发布资产清单核对。读取了 Alma 完整树索引，对 31 个抽查文件核验 Git 对象，确认其均未出现在正式标签与初次读取提交的差异内。尚待 P0 运行实证的重点为桌面各架构打包、进程隔离、受限工具权限、头部关联、终态映射、真实导入与手机任务质量。路由存在仅表示具备候选接口。

- [Alma 仓库结构](https://github.com/yetone/alma/tree/v0.4.3172) · [服务启动](https://github.com/yetone/alma/blob/v0.4.3172/server-go/cmd/alma-server/main.go) · [桌面启动选择](https://github.com/yetone/alma/blob/v0.4.3172/desktop-native/internal/sidecar/sidecar_launch.go#L143) · [路由清单](https://github.com/yetone/alma/blob/v0.4.3172/server-go/contract/ROUTES.md)
- [回合请求](https://github.com/yetone/alma/blob/v0.4.3172/electron/server.ts#L22702) · [普通发送去重](https://github.com/yetone/alma/blob/v0.4.3172/electron/send-dedupe.ts) · [快照合并](https://github.com/yetone/alma/blob/v0.4.3172/shared/lib/threadStateLedger.ts) · [增量重建](https://github.com/yetone/alma/blob/v0.4.3172/desktop-native/internal/api/delta.go) · [话题通知](https://github.com/yetone/alma/blob/v0.4.3172/electron/server.ts#L21799)
- [工具审批路径](https://github.com/yetone/alma/blob/v0.4.3172/shared/lib/handoffApprovals.ts) · [追问路径](https://github.com/yetone/alma/blob/v0.4.3172/shared/lib/handoffQuestions.ts) · [MCP 会话标识](https://github.com/yetone/alma/blob/v0.4.3172/electron/mcp-client.ts#L255) · [Go 会话头测试](https://github.com/yetone/alma/blob/v0.4.3172/server-go/internal/mcpclient/session_header_test.go) · [工具选择](https://github.com/yetone/alma/blob/v0.4.3172/server-go/internal/turntools/active.go)
