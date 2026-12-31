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

## LOOP 对话与 Alma 原生回合的差异

普通 Loop 对话的最终模型回合确实通过 `engine.agent.alma.chat/chat_with_stop` 进入 Alma，Alma WebSocket generate、reasoning/text 分 part、流式增量和线程历史同步均已接通。它不是 Alma 原生能力的全量透传。`run_turn_with_stop` 在 Alma 之前有 `phone_tools::instant::answer`、`sma::recovery::local_resume` 和 legacy `device_query::answer` 等本地 shortcut，命中时整轮不调用 Alma。

进入 Alma 的回合也被 Loop 主动产品化。`alma::prompt` 固定发送“你是 LOOP，只依据实际工具回执说明已执行的操作”，并把业务上下文、计划、任务和历史作为 `ephemeralContext` 资料。`chat_request` 每轮重配 Alma thread 的 skills/tools，工具只来自选中的 Loop skills 和 LOOP 自己注册的 MCP。普通对话没有通用 shell、terminal 或临时 Python 工具，`run_script` 只在测试审批 fixture 中强制加入。因此 Alma 原生常见的命令执行、临时脚本和自由工具编排在 Loop 对话中结构性不可见。

Loop 还过滤 `*.publish` skill，并将匹配到的发布、SMA、即时任务交给本地业务路由或确定性 runner。这些差异解释了 Loop 输出更像受控产品编排，而不是 Alma 原生的命令/脚本型 Agent。它们分别对应三类决策。业务事实、设备动作、发布审批和结果回执继续由 LOOP Host 负责，属于产品边界。若要求 Alma 原生的命令/脚本工作流，需要新增经过审批、工作目录隔离和审计的 LOOP shell/terminal/temporary-script MCP，并明确哪些回合允许绕过本地 shortcut 进入 Alma。

