# LOOP x Alma 当前改造状态

本文只记录当前仓库和已执行回归能证明的事实。

## 产品边界

| 领域 | 当前结论 | 证据 |
| --- | --- | --- |
| 产品界面 | LOOP UI 是唯一产品界面，设置页显示 Alma harness | src/loop/pages/settings/General.tsx、src/loop/pages/settings/Mcp.tsx、src/loop/pages/settings/Hooks.tsx |
| 业务事实 | LOOP SQLite、业务规则和 task 状态机继续由 LOOP Host 管理 | crates/loop-core、src-tauri/src/loop_cmds.rs、src-tauri/src/computer_task_cmds.rs |
| 通用 Agent harness | Alma sidecar 提供线程、模型回合、memory、Skills、MCP、Hooks、Task、handoff 和审批 | crates/alma-client、src-tauri/src/alma |
| 执行器 | 手机、浏览器和电脑动作继续经过 LOOP executor 与 Host gateway | crates/loopd、src-tauri/src/android_bridge.rs、src-tauri/src/browser、src-tauri/src/computer_task_cmds.rs |

## 已有强证据

- Alma v0.4.3172 packaged capability matrix 通过 7/7。
- Alma Skill tool 两轮 packaged roundtrip 通过。
- LOOP Host Skill tool roundtrip 通过。
- LOOP Host 普通 Alma chat 通过。
- Alma handoff question 和 approval UI 闭环通过。
- Alma Task 子 Agent packaged roundtrip 和 LOOP Host acceptance 通过。
- Chrome/Edge DevTools browser workflow 通过。
- Alma browser owner-scoped MCP acceptance 通过。
- Android、domain、browser、computer MCP thread-bound 契约已通过。
- computer_start JSON-RPC 到 authenticated Host bridge 通过。
- Host routed computer read-only acceptance 通过。
- pnpm build、cargo check、Alma lock/target gate 通过。
- LOOP 命令契约双向审计通过。

## 本轮对话与 Alma 手机 runtime 修复（2027-01-01）

- 对话首屏不再等待首个模型增量才显示状态：`chat-start` 和发送后的 pending 状态立即进入「正在思考」；Alma 的 `tool_analysis_progress` / `skill_analysis_progress` 会转成中文步骤「正在判断需要哪些工具 / 技能」，并沿用既有 `chat-delta` 时间线。
- 每回合 MCP 配置不再调用 Alma 的全量 `refresh`。LOOP 以原子方式更新 Alma profile 的 `mcp.json`，只调用 `mcp-client/reconnect/:name` 重启当前服务器；启动时清理旧的 `loop-domain-thr_*`、`loop-android-thr_*` 和 `loop-computer-*` 条目，保留用户与浏览器服务器。实测 87 个服务器时单服务器重连约 59ms，全量刷新约 3.5s。
- Alma profile 新增带 marker 的 `AGENTS.md`，默认要求 reasoning 使用简体中文、正文沿用用户语言；已有非 LOOP 文件不会覆盖。原有用户 prompt 仍保留同一语言约束。
- 修复 Alma 手机任务注册回合的排队：同话题已有回合时先排队，回合结束后再启动任务回合，并为任务回合持有 `TurnGuard`。能力 token 允许覆盖签发后本回合创建的新任务，但仍拒绝旧任务、跨话题、过期和篡改 token。
- 修复原生 Android `launch`：桥接层不再提前移除 `package`，启动 / 回桌面不再要求目标应用已经在前台；启动后等待并重新读取目标应用页面。
- 自动化验证：`alma-client` 本地 8 项通过；`loop-core` capability 测试通过；原生 Android executor 测试通过；TypeScript、Vite production build、`scripts/smoke-chat-activity.py` 通过。未覆盖真实手机任务的完整真机矩阵；打包 Alma contract tests 仍按 `#[ignore]` 规则留给发布 runner。

## 当前发布门禁

release workflow 在 native runner 执行全部 packaged_ Alma contract tests，而不只执行进程启动 smoke。门禁覆盖基础 server、handoff、approval、Task、Skill 和 hooks。

命令契约审计当前结果：343 条唯一命令、176 条远端登记项、177 条 dispatch 注册项，重复、缺失和反向遗漏均为零。

## 仍未完成

- P2 线程历史导入已完成。LOOP thread/message/project/attachment/memory 映射、digest、批次进度、恢复计划、原批次重试、设置页入口、packaged thread ID/幂等、Task recovery、background Task stop/status，以及 LOOP Host 批量导入、Alma 重启后回读和失败批次恢复验收均已通过。LOOP digest 变化时会删除并用稳定 thread ID 重建 Alma 历史副本，避免 Alma data/import 对旧 thread 的幂等跳过导致回读缺消息。
- 附件实体上传与逐文件回读已经接入。线程导入现在把 LOOP 本地附件编码为 Alma `file` parts，并有 16 项历史导出回归。LOOP 仍是附件事实源，尚未做 Alma 侧附件编辑或反向回写。
- LOOP memory 到 Alma memory 的显式单向同步已经接入并按 text/LOOP memory ID 去重。Alma memory 反向回写 LOOP 尚未接入。
- P4 手机 runtime 已完成第一阶段切换，并已有 Host 级 stop → continue → receipt → finish 契约测试。新安装和未设置 runtime 默认使用 `alma-mcp`，只有显式选择 `legacy-engine` 才启用旧路径。`alma-mcp` 普通手机任务会启动 Alma 回合，Alma 只能通过 thread/task-bound LOOP 手机 MCP 工具工作。Host 在 Alma runtime 下使用新的 `engine_host::android::execute_native`，直接由 LOOP `Device` 执行 observe、locate、wait、diagnose、scroll、navigate，并把 `executor=loop-native` 和 `runtime=alma-mcp` 写入回执。滚动动作必须匹配当前帧已观察到的可滚动容器。`loop_run` 在 Alma runtime 下 fail-closed，不能绕过任务绑定回到旧 engine。`legacy-engine` 仍保留旧 `engine_host::android::execute`。任务创建时落库的 `alma_phone_task_runtime.runtime` 现在优先于全局设置，恢复、继续、回答、对话回合结束后的卡片启动、SMA asking 启动、发布队列启动和 `drive()` 二次分流均保持同一 runtime，`start_sma_alma` 也会拒绝 legacy 任务，避免设置变更后任务跨 runtime。当前 SMA 的 `alma-mcp` 只表示路由和取消使用 Alma，实际手机动作仍由 `sma-deterministic` LOOP runner、Appium 和脚本执行，任务历史会明确记录该 executor。SMA 已接入同一 cancellation registry；LOOP 继续负责 SMA 脚本、账号绑定、手机租约和业务回执。真正让 Alma Agent 通过 thread-bound MCP 逐步接管 SMA，仍需补齐写动作、checkpoint 和 verified finish 契约。
- P4 真机矩阵仍未完成。已在 Xiaomi 2211133C（serial `467d2da5`）执行 `android_stdio_readonly_search`。前台窗口解析已修复，`mCurrentFocus=NotificationShade` 时会回退 `mFocusedApp`，并通过 `loop-device` 15 项单元测试。搜索框对 Xiaomi 的 `搜索, ` / `搜索，` 前缀也已统一规范化，Alma/LOOP navigate、enter 和输入分发不再把它误判为残留文字。真机测试已越过设备发现、前台识别和页面读取，当前停在输入后文本回读确认。该设备未安装 ADBKeyboard，scrcpy 输入通道未建立，系统剪贴板命令不可用，因此非 ASCII 搜索词无法得到可靠回读。Loop 按安全策略停止重复输入，没有降低输入回执门禁。沙箱内 ADB daemon 曾因 `Operation not permitted` 启动失败，获授权后已能访问设备。
- P4 真机矩阵执行清单：先设置 `LOOP_ANDROID_TEST_PHONE=<serial>` 并确认 `adb devices -l` 为 `device`，再运行 `cargo test --locked -p echo-hand --lib android_stdio_readonly_search -- --ignored --nocapture`、`cargo test --locked -p echo-hand --lib android_app_page_acceptance -- --ignored --nocapture`、`cargo test --locked -p echo-hand --lib android_device_* -- --ignored --nocapture`（按测试名筛选）、SMA 真实环境测试 `SMA_TEST_FRESH_APPIUM=1 cargo test --locked -p echo-hand --lib sma_setup::tests::isolated_install_and_recheck -- --ignored --nocapture`，以及接管/弹窗/掉线/结果未知对应 ignored 测试。每项需记录 serial、App 版本、runtime、任务 ID、回执和最终状态，写操作使用专用测试账号。
- 已接入 Xiaomi 2211133C（serial `467d2da5`）执行只读搜索验收。目标应用可启动、UI 树可读取、搜索框可聚焦，但设备未安装 ADBKeyboard，scrcpy 输入通道未建立，系统 `cmd clipboard` 不可用，导致非 ASCII 搜索词输入无法得到可靠回读，Loop 按安全策略停止重复输入。已从 ADBKeyBoard 官方仓库取得公开 APK 并尝试通过 host streaming 和 `/data/local/tmp` 两种方式安装，MIUI 均返回 `INSTALL_FAILED_USER_RESTRICTED`，需要手机端开启 USB 安装或确认安装。该结果证明设备输入能力前置条件缺失，不能降低输入回执门禁。
- Alma Task 子 Agent 的 status/resume/stop API、thread 归属校验和 packaged route/background Task contract 已通过。人工中断后的完整 resume lifecycle 尚未完成。
- 真实平台账号浏览器登录、发布核验和多平台选择器验收尚未完成。
- 云机、relay、移动端统一 Alma 调度尚未完成。
- 已对本地 Alma v0.4.3187 候选做升级入口审计：核心 server、Task、Skill、handoff、attachments 入口均存在，候选版本和 commit 与锁定版本不同。由于当前候选源码没有可用 Git 历史，尚未完成逐文件 diff、实际替换 bundle、运行 packaged 矩阵和回退演练，因此不能视为升级完成。

## 下一主线顺序

1. 完成 P0 全矩阵并保持 release packaged contract 全绿。
2. 继续 P4 手机主线，补齐真机输入通道后重跑只读搜索，随后迁移 SMA、审批接管、人工中断恢复和结果证据矩阵，最后关闭旧手机 engine 路径并重跑真机任务集。
3. P4 收口后优先进入 P5 运营主线，覆盖空间、账号、日程、发布、浏览器、创意和诊断，再进入 P3、P6。

P5 首轮运营审计已完成：发布/浏览器已有重复 dispatch、证据回写、排期持久化、失败不重试、时区和原子排期测试；诊断页面返回时保留 Phones 的设备、账号和 tab 筛选。已修复发布队列在 Alma MCP 下先占用旧 executor reservation、再启动 Alma task 的自锁问题，发布型 SMA running 状态也不再错误调用 asking-only claim；到期排期会拒绝账号时区变化和账号移除。后续从空间、账号、日程中选择下一个业务缺口切片。

## Alma MCP 手机动作边界

当前 `loop_phone_task_action` 只暴露 `scroll` 和 `navigate`。这是普通 Alma 手机任务的导航级动作面，不是 USB 调试权限故障。底层 LOOP Gateway 已有 tap、输入、提交授权和结果核验能力，但没有把 raw 写动作开放给通用 Alma 任务。现有 SMA/发布流程绕过该 generic action，进入账号绑定的 publisher/SMA runner、审批和 verified receipt 链路。

若未来让 Alma Agent 直接完成发布，必须新增持久化 `publish` capability，并绑定账号、手机、应用和 publisher skill。Host、MCP schema、native operation 和契约测试需要同时增加受控 tap/text/key。每次写动作都要基于 fresh observation、唯一控件或聚焦输入框、一次性提交授权和终态回读。普通手机任务继续保持 scroll/navigate 边界。

## Capability token 协商

LOOP Host bridge 已增加 capability envelope 的签发与校验纯函数。token 包含 thread、task、issuedAt、expiresAt 和基于 `LOOP_HOST_TOKEN` 的 SHA-256 proof。校验覆盖跨线程、跨任务、过期、尚未生效、错误 secret 和篡改。Alma MCP 请求会在存在 `LOOP_CAPABILITY_TOKEN` 时自动携带该 envelope，Host bridge 仍保留旧 loopback token 兼容路径。

Host bridge 现在会把请求中的 capability envelope 传入业务 handler，`capabilities` 发现操作在携带 token 时执行签名、thread、task 和 expiry 校验。旧调用继续兼容。后续写权限 Host op 将逐步切换为强制 capability 校验。

## 新的总目标：高能力 Alma hidden runtime

LOOP UI 仍是唯一产品界面，LOOP SQLite、业务规则和 Host executor 仍是事实与动作唯一入口。Alma 保持隐藏的高能力通用 Agent runtime，负责理解意图、拆解任务、发现能力、调度工具、编写临时脚本并补足 LOOP 尚未覆盖的能力。当前“受控 harness”描述只适合说明事实边界，不应继续作为 Alma 的低能力上限。

后续架构按四层推进。普通对话尽量统一进入 Alma，Loop 只渲染 reasoning、正文、工具进度、命令输出、审批卡和回执卡。本地 `instant`、SMA recovery 和 legacy device shortcut 应逐步改成 Alma 可调用的 Host tools。工具授权从静态窄白名单演进为按线程、任务和能力 token 的 capability negotiation。L0 提供 Loop read/domain/phone/browser/computer 能力，L1 提供经过 Host 审计的 shell、Python、文件和 workspace broker，L2 提供 Skill、MCP discovery、Task 和子 Agent，L3 提供外部网络和长期后台能力。

Alma 可以自主规划、发现工具和编写临时脚本，但 shell、Python、文件、进程和网络只能经 LOOP Host broker。工作目录、文件范围、超时、输出大小、网络权限、审批、审计和 unknown-result 由 Host 管理。业务数据库不暴露通用 SQL 写入，业务变化继续使用 domain commands。手机、浏览器和电脑动作继续只能经过 Host executor，写动作继续要求 fresh evidence、审批和 verified receipt。

本轮新增的 `loop_sma_status` 是该方向的第一层 contract。它是 thread/task-bound 只读工具，返回经过脱敏的 script、账号、手机、参数、步骤和阶段 checkpoint，并明确 `executor=sma-deterministic`。它不启动任务、不执行动作、不改变状态，也不会泄露路径、hash、token 或原始 checkpoint 内容。

## LOOP 对话与 Alma 原生回合的差异

普通 Loop 对话的最终模型回合确实通过 `engine.agent.alma.chat/chat_with_stop` 进入 Alma，Alma WebSocket generate、reasoning/text 分 part、流式增量和线程历史同步均已接通。它不是 Alma 原生能力的全量透传。`run_turn_with_stop` 在 Alma 之前有 `phone_tools::instant::answer`、`sma::recovery::local_resume` 和 legacy `device_query::answer` 等本地 shortcut，命中时整轮不调用 Alma。

进入 Alma 的回合也被 Loop 主动产品化。`alma::prompt` 固定发送“你是 LOOP，只依据实际工具回执说明已执行的操作”，并把业务上下文、计划、任务和历史作为 `ephemeralContext` 资料。工具和技能的选择现在交给 Alma：每轮发送 `tools: ["__auto__"]`，线程也配置为 `tools: ["__auto__"]`、`skillIds: "__auto_skill__"`，Loop 只注册自己的 Host MCP 服务器。Alma 用一个辅助模型在回答前选工具和技能（`toolModel` 指向 Loop 的临时模型，`chat.autoSelectWaitSeconds` 为 10 秒），选出的工具包含 Alma 原生的 Bash、Task、Skill、run_script 以及 Loop 注册的 MCP 工具。原生 Bash 经过 Alma 的工具审批（`ALMA_TOOL_APPROVAL=ask`），在 LOOP 里以审批卡呈现；完全访问模式下 LOOP 自动放行。

空工具列表不是“无偏好”：Alma 把空数组读作“本线程不使用任何工具”，只剩常驻的画图和提问工具，并关闭技能自动发现。这正是「只有画图和提问、没有 Bash、没有设备执行器」的成因，已由 `packaged_alma_discovers_the_device_executor_through_the_anthropic_gateway` 验收：默认的 Anthropic 协议对话模型下，Alma 经 Loop 模型网关自行发现并调用设备执行器。该验收同时覆盖第二个成因——Alma 的工具/技能分析请求固定走 OpenAI 的 `/v1/chat/completions`，只有主回合走 `/v1/messages`，网关在 Anthropic 路由下接受并转换分析请求，主回合保持字节级原样转发。

Alma 的工具分析模型是整台服务的全局设置，而不同线程的回合可以重叠；`ToolModelLease` 让并发回合共享该设置，最后一个回合结束时才复位。分析请求的用量单独计入回合用量和成本（`helperInputTokens`/`helperOutputTokens`）。

Loop 仍过滤 `*.publish` skill，并将匹配到的发布、SMA、即时任务交给本地业务路由或确定性 runner。业务事实、设备动作、发布审批和结果回执继续由 LOOP Host 负责，属于产品边界。Alma 原生的 shell 能力现在对 Loop 对话可见（Alma 运行在隔离的 profile 目录中），但它不经 LOOP Host broker 的工作目录、文件范围、超时和审计；若要按总目标收敛，需要把 shell、Python、文件、进程和网络逐步迁到经过审批和审计的 LOOP Host broker，并明确哪些回合允许绕过本地 shortcut 进入 Alma。

