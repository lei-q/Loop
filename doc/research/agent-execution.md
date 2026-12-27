# Pi、Oh My Pi、Claude Code、Codex 如何执行任务，LOOP 能借鉴什么

2026-12-25。Pi、Oh My Pi（OMP）、Codex CLI 按下文链接固定的源码快照分析，Claude Code 按官方产品及 SDK 文档分析。这里的“轮”指一次模型请求和对应的工具处理。各产品对 turn 的计数口径有差异。以下比较执行机制，实际成功率需要用同一组任务测量。

## 1. 从模型调用到任务结束

四者都把用户目标、规则、可用工具及已有证据发给模型。模型返回文字或带参数的工具请求，运行程序检查权限、执行请求、把结果与调用 ID 配对，再决定是否继续。一次请求可以产生多个工具调用，一项任务也可以跨多次请求。以“改完代码，确保测试通过”为例，修改工具的回执只能说明文件写入情况，最后一次相关测试的结果才回答验收问题。[Claude Agent SDK 示例](https://code.claude.com/docs/en/agent-sdk/agent-loop#turns-and-messages) · [Pi 工具循环](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L172-L325)

LOOP 最值得先做的是保存已执行工具的回执、按交付证据验收、给最后一步留出核验预算。第 3 节给出可复现的失败路径和改法，第 4 节给出配对测量方案。

### Pi · 把模型请求、工具执行、下一轮决策分开

- **请求**。`runLoop` 在下一轮前接收用户追加指令，允许宿主更新上下文、模型和推理强度。`streamAssistantResponse` 在请求边界转换消息，按供应商解析凭据，调用宿主传入或注册的流式函数。工具结果回填后，宿主可通过 `finishTurn` 指定继续或结束。运行中插话和自然停下后才处理的后续任务分别排队。[主循环](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L172-L325) · [请求边界](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L390-L419) · [流式函数](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/stream-fn.ts)
- **执行**。工具参数先按声明校验，再调用可选的执行前检查。批内只要有一个工具声明串行，整批就串行。输出因长度截断时，即使解析器拼出了合法 JSON，也给整批调用逐项返回“未执行”，让模型重新生成完整参数。[参数检查](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L724-L761) · [截断处理与调度](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L481-L533)
- **恢复**。启用自动重试时，可恢复的服务错误按预算指数退避。启用自动压缩时，上下文溢出或可恢复的截断会移除失败响应、压缩后续试一次。已成功的响应触发阈值压缩时，保留结果并跳过重放。[重试策略](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/coding-agent/src/core/agent-session.ts#L3988-L4086) · [压缩分支](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/coding-agent/src/core/agent-session.ts#L3205-L3323)

### Oh My Pi · 让模型看见哪些操作真正执行过

- **请求和路由**。`streamAssistantResponse` 使用注入的流式函数或 `streamSimple`，后者按传输方式和模型 API 分派。可选的 `retry.fallbackChains` 按角色或模型配置限流、配额耗尽时的后备模型。可单独配置的 Advisor 在独立上下文审阅执行过程。[主循环](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/packages/agent/src/agent-loop.ts#L2402-L2426) · [分派](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/packages/ai/src/stream.ts#L1142-L1200) · [后备模型](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/README.md#L409-L414) · [Advisor](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/README.md#L199-L203)
- **纠偏**。若宿主要求先完成某个工具调用，模型走偏时，OMP 给跳过的调用逐个补齐结果，在供应商支持时强制选用指定工具，并限制升级次数。未调用的工具用 `executed: false` 标记，截断时还提示拆小输入。跨轮重复检测命中后，`LoopGuards` 将纠偏消息同时写入当前上下文和会话记录。[前置要求](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/packages/agent/src/agent-loop.ts#L1940-L1984) · [未执行结果](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/packages/agent/src/agent-loop.ts#L4422-L4459) · [重复调用检测](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/packages/coding-agent/src/session/stream-guards.ts#L186-L230)
- **过期操作**。Hashline 编辑用内容哈希标识读到的行，目标内容已变化时拒绝过期补丁。对应到手机操作，可以让点击携带观察版本，在执行前确认目标控件仍对应当时看到的对象。这是对 LOOP 的迁移建议。[Hashline](https://github.com/can1357/oh-my-pi/blob/3766207235cff9469925705895436938820722e6/README.md#L233-L235)

### Claude Code · 把验收条件放到停止时检查

- **基本循环**。Claude Code 组织项目规则、对话、工具和执行结果，Claude 模型选择下一步。Agent SDK 对外暴露工具调用、结果和最终 `ResultMessage`，调用方可设轮数和费用上限，并据结果类型识别预算耗尽。临近上下文上限时自动摘要，连续压缩仍迅速填满时会停止并报错。[工作原理](https://code.claude.com/docs/en/how-claude-code-works#the-agentic-loop) · [SDK 循环](https://code.claude.com/docs/en/agent-sdk/agent-loop#turns-and-messages) · [上下文管理](https://code.claude.com/docs/en/how-claude-code-works#when-context-fills-up)
- **工具调度**。SDK 用 `AssistantMessage` 提供工具请求，把执行结果放入 `UserMessage`。被拒绝的调用也会回传拒绝原因。独立只读工具可以并发，修改状态的工具顺序运行。LOOP 若要降低耗时，可先试独立资料查询并发，同一台手机的读屏和动作要遵守先后依赖。[消息流](https://code.claude.com/docs/en/agent-sdk/agent-loop#turns-and-messages) · [并发规则](https://code.claude.com/docs/en/agent-sdk/agent-loop#parallel-tool-execution)
- **可选验收**。`Stop` 钩子可运行脚本，检查失败时用 `decision: "block"` 和具体原因要求继续。`/goal` 使用单独的模型调用，根据条件和会话证据给出已满足、未满足或无法满足的判断。评估器只能看到会话中提供的证据，命令或页面回读仍要由执行端完成。达到用户设定的停止上限也可能结束目标，统计时要单独识别。[Stop 控制](https://code.claude.com/docs/en/hooks#stop-decision-control) · [目标评估](https://code.claude.com/docs/en/goal#how-evaluation-works) · [证据范围](https://code.claude.com/docs/en/goal#write-an-effective-condition)

### Codex CLI · 管理请求、在途工具和会话历史

- **请求**。Rust 核心的 `run_turn` 调用 `run_sampling_request`，Responses 请求带模型、历史输入、工具、推理参数和流式选项。`open_model_response` 根据供应商能力和当前连接状态使用 WebSocket 或 HTTP。可重试的流错误按错误类型和服务端等待时间处理，传输切换也遵守重试时间。[主循环](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L821-L857) · [请求字段](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/client.rs#L1552-L1573) · [传输选择](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/client.rs#L3134-L3178) · [恢复策略](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/responses_retry.rs#L143-L239)
- **工具与停止**。完整输出项交给 `handle_output_item_done`，收尾时 `drain_in_flight` 收集已启动工具的结果并记入历史。是否继续取决于模型是否需要后续处理、待处理输入和恢复提示。正常停止前还可通过 Stop 钩子注入具体的续做要求。[输出项](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L3777-L3798) · [收集结果](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L4262-L4281) · [写入历史](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L3271-L3298) · [停止条件](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L922-L1103)
- **长任务**。自动压缩可在同一任务的多次模型请求之间发生。以本地摘要路径为例，压缩请求带上已执行工具信息，若摘要请求本身超窗且输入有多项，则移除最早一项后重试，优先保留最近的工作状态。[压缩触发](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L977-L1034) · [摘要路径](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/compact.rs#L320-L410)

## 2. LOOP 从对话到执行

审查基线为 `9b3c17c`（v0.2.39）。实验用本地模拟模型、设备和 Codex 事件。评审期间工作区另有手机动作回执与恢复改动，手机用例已在该提交的独立快照复跑。下文源码行号对应此提交。[主对话依赖](../../agent/package.json) · [引擎依赖](../../engine/package.json)

| 路径 | 怎么调用模型 | 谁决定下一步和结束 |
|---|---|---|
| 主对话 | Rust 发 `chat`，`chatPi` 把规则、工具描述、话题摘要、最多 16 条旧消息和当前请求交给 Pi Agent Core 1.6.0。适配器走 OpenAI Chat Completions 或 Anthropic Messages。PDF、视频等走 AI SDK 兼容路径，部分工具和 Hook 可用性不同。 | Pi 串行跑工具，把结果交回模型，下一次请求可补载能力。每次 `chatPi` 上限 12 轮。目标模式还能由 Rust 在任务结束后唤醒对话。两种上限要分开看。[路由](../../agent/planner/chat.ts#L609) · [模型适配](../../agent/models/pi-models.ts#L26) · [对话循环](../../agent/planner/harness.ts#L308) · [唤醒](../../src-tauri/src/loop_cmds.rs#L2073) |
| 手机办事 | `phone_task` 登记任务，Rust 分配设备，通过 JSON-RPC 发 `run.start`。独立 Node 引擎用另一版本的 Pi AI 客户端，每次依据目标、画面、近期动作和反馈生成一个 JSON 决策。 | 可信导航或技能能直接走，走偏时模型接手。守卫和宿主检查后执行，再读屏。普通桌面任务的完成声明经规则和模型复核，结果写回任务卡。SMA 脚本有独立执行路径。[派发](../../src-tauri/src/phone_task_cmds.rs#L316) · [宿主](../../crates/loop-core/src/engine_host.rs#L1323) · [规划器](../../engine/scripts/host/engine.ts#L777) · [引擎模型](../../engine/src/models/planner.ts#L84) · [验收](../../engine/scripts/host/engine.ts#L510) |
| 电脑任务 | `computer_task` 委托 Codex app-server，用 Responses 协议，通常先 `thread/start` 再 `turn/start`。 | Codex 管内部工具循环，LOOP 处理审批、动态工具、事件及交付。视频有独立文件和媒体流核验。[适配器](../../agent/computer/codex/app-server.ts#L23) · [执行与收尾](../../agent/computer/codex/task.ts#L218) |

**一次点击需要多少次模型调用？** 在仓库的“打开设置”模拟任务里，普通桌面路径先请求下一步，执行一次点击，再请求模型给出所见结果，最后让裁判核对。启用学习后还会请求一次反思，共 4 次。托管设置将决策和学习指向同一手机模型，裁判缺省也复用它，但另建上下文。外部配置可以单独指定裁判。[模拟宿主](../../engine/scripts/host/engine.test.ts#L597) · [托管配置](../../src-tauri/src/phone_engine_settings.rs#L175) · [裁判选择](../../engine/scripts/host/engine.ts#L513) · [反思](../../engine/scripts/host/engine.ts#L709)

## 3. 离线复现与修复优先级

### P0 · 工具出错或模型断流，已做过的事可能再做一次

**复现**。在 `chatPi` 中开启中等思考，模拟已获准的本机脚本工具在临时文件追加一行。下一次模型请求返回 `400 Upstream rejected the request`，降级后模型再次给出同一命令。文件有 **2 行**，最终 `toolLog` 仅 **1 条**，且学习结果把该模型记为不支持思考。测试使用模拟供应商，仅在临时目录写标记。[现有模拟工具夹具](../../agent/computer/local/local.test.ts#L114) · [降级分支](../../agent/planner/chat.ts#L1183) · [拒绝分类](../../agent/models/thinking.ts#L182)

**原因**。温度降级检查 `toolsRan`，思考降级检查 `turn.changes` 和 `turn.reports`。后两者覆盖记忆改动和部分任务登记，无法代表所有本机命令和 MCP 写入。降级会创建新 Agent。已有的同轮登记去重覆盖五种业务工具，覆盖范围也和这两项判断不同。[温度分支](../../agent/planner/harness.ts#L280) · [本机工具](../../agent/planner/chat.ts#L965) · [登记去重](../../agent/skills/loop-tools.ts#L151) · [既有降级用例](../../agent/src/agent.test.ts#L2189)

**改法**。先让所有整轮重试共用一个判定。任何可能写入的工具一旦开始，保留请求 ID、参数摘要、执行状态和回执。从上一个完整的工具结果继续模型请求，重试过程累计日志和费用。回执丢失时先查目标现状，无法确认就报告“结果待核对”。只有供应商明确拒绝推理参数时才更新思考能力记录。Pi 的续请求要求最后一条有效消息是用户输入或工具结果，恢复前需移走失败响应并保留工具调用配对。[Pi 续请求](https://github.com/earendil-works/pi/blob/e85bdbe11ff632055af9717014716b24dced6719/packages/agent/src/agent-loop.ts#L73-L101) · [Codex 在途结果回收](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/session/turn.rs#L4262-L4281)

**同一问题也影响错误计数**。让模拟宿主的 `list_phones` 抛出“设备服务不可用”，模型拿到了含 `error` 的 JSON，但 `toolLog` 和 `trace.tools` 的 `isError` 均为 false。另一路 `skill-trace` 已能识别业务失败。可复用它的判断，为工具适配器显式返回“未执行、执行成功、执行失败、结果未知”，并区分“已登记”和“任务已完成”。[异常转结果](../../agent/skills/loop-tools.ts#L138) · [工具封装](../../agent/planner/harness.ts#L107) · [业务失败识别](../../agent/planner/skill-trace.ts#L54)

### P0 · 回合结束可以被记成业务完成

| 离线输入 | 实际结果 | 建议 |
|---|---|---|
| 要求生成销量表格。模拟 app-server 回答“缺少原始数据，无法导出表格”，随后发出 `turn/completed` | 真实 `runComputerTask` 发出 `done`，文件列表为空。继续沿 Rust 代码追踪，有关联意图时会写入 `verified.passed=true`。 | 登记时区分文本答复、生成文件、修改已有文件、视频等目标。要求生成文件的任务应从约定路径或用户指定位置回读本次产物，检查格式和必要字段。可沿用视频核验模式。[电脑任务](../../agent/computer/codex/task.ts#L244) · [状态入库](../../crates/loop-core/src/computer_task.rs#L154) · [验证事件](../../crates/loop-core/src/task_intent.rs#L209) |
| 目标模式调用 `goal_status(done)`，证据是一个空格，最后回答“还没有执行” | 返回 `goalStatus=done`。此值影响目标模式下一次自动唤醒。当前进度函数只保存状态，宿主在这里没有核对证据。 | 把 `done` 当作验收申请，用任务 ID、工具回执或产物引用核对必须项。缺项时给一次具体补查机会。现有 Stop Hook 异步触发，无法阻止结束，需在返回结果前显式检查。[进度函数](../../agent/planner/chat.ts#L630) · [Stop](../../agent/planner/chat.ts#L1210) · [唤醒判定](../../src-tauri/src/loop_cmds.rs#L2073) |
| 首轮说“我先查一下”，连续 12 轮调用查询工具，第 13 轮备有最终答案。另测纯文本被 `length` 截断 | 第一例返回“我先查一下”，第二例直接返回半句“共有 5 条，分别是第”。 | 在预算内预留只总结的一轮，关闭执行工具。区分正常结束、轮数耗尽、文本截断、工具待回执。保留有正文且只做标题等收尾操作的合法终止。Pi Core 已保护截断的工具参数，主对话仍需处理截断正文。[轮数上限](../../agent/planner/chat.ts#L516) · [收尾逻辑](../../agent/planner/harness.ts#L342) · [取最后一段文字](../../agent/planner/harness.ts#L384) |

### P1 · 手机能到达目标，却可能来不及验收

**预算边界**。模拟手机从店铺点进聊天页，动作上限为 1 时，画面已到聊天页，执行 1 次，核验 0 次，以 `budget_exceeded` 中止。上限为 2 时仍只点 1 次，核验 1 次，成功。桌面 RPC 夹具“打开设置”也复现了上限 1 时的中止。循环进入下一轮时先查动作额度，最终核验也检查同一额度。建议在派发动作前限制动作数，为末帧判断和最终核验单独预留时间与费用。若总时间或费用已耗尽，返回已完成项与待核对项。[预算定义](../../engine/src/execution/loop.ts#L313) · [检查顺序](../../engine/src/execution/loop.ts#L435) · [最终核验](../../engine/src/execution/loop.ts#L943) · [费用上限测试](../../engine/scripts/host/engine.test.ts#L777)

**页面反复切换**。在“找订单”模拟任务里，让规划器在店铺和聊天页来回点击。8 次动作都改变了画面，唯一升级事件是预算耗尽。当前有原地不变检测、单次滑动约束和列表停滞检测。可引入 OMP 的跨轮检测，按“子目标、起始页、动作及目标、结果页、已新增证据”记录转移。同一段路线反复出现且没有新增证据时，提示已试路径和缺项，允许一次换路。重复刷列表但每次都得到新条目、按要求计时浏览和逐条处理不同对象的任务应继续。通用回退函数依赖 `deps.navigation`，基线的 `loopDeps` 没传它，Playbook 自带的起点导航另有入口。[检测](../../engine/src/execution/loop.ts#L858) · [导航条件](../../engine/src/execution/loop.ts#L414) · [宿主装配](../../engine/scripts/host/engine.ts#L790)

**缺证据后的恢复**。规则发现计数缺底部、未进主页等问题时，已经会把原因交回规划器重做。模型裁判返回 `uncertain` 时，模拟轨迹直接结束为 `fail`。裁判只带终点和最多 4 幅过程画面，控件树文字每屏最多 40 条，长任务的关键帧可能被挤掉。把“证据不足”“明确未达成”“裁判服务不可用”拆开。先按缺项从已授权轨迹取证，再允许一次只读补查。服务故障仅重试核验，写操作结果未知时查记录，避免重复执行。[规则](../../engine/src/execution/completion-criteria.ts#L158) · [规则驳回](../../engine/src/execution/loop.ts#L536) · [裁判选帧与解析](../../engine/src/models/judge.ts#L91) · [终态测试](../../engine/scripts/host/engine.test.ts#L745)

**长任务的具体做法**。例如“查前五条视频的标题、作者、点赞数，生成表格”。当前桌面入口通常创建一个 `task` 子目标，规划器保留最近 8 条动作摘要。已有跨屏清单适合扩展成逐项证据，记录首见顺序、条目标识、字段值、来源帧和缺项。第 3 条点赞数缺失就定向补第 3 条，界面只显示“赞”时记录原始显示状态。导出后回读表格并逐行比对，恢复时先复用已核实项。压缩保留这些事实、用户限制及待处理动作，旧页面和大段工具输出按引用取回。[子目标装配](../../engine/scripts/host/engine.ts#L642) · [动作记忆](../../engine/src/models/planner.ts#L49) · [跨屏清单](../../engine/src/execution/ranked-results.ts) · [桌面续办](../../src-tauri/src/phone_task_cmds.rs#L318)

### P1 · 统计会把动作、核验和学习混在一起

- 同一模拟设置任务，1 次设备动作上报 `steps=11`，字段来自轨迹序号。开启同价学习路由后，拦截到 4 次请求，轨迹里有 3 条 `ModelCalled`，按夹具定价每次 0.001 美元，`run.finished.cost` 为 0.003 美元。执行终态写入后才反思，结果通知又等待反思，失败时还可能等失败研究。将动作、决策、重试、核验、学习分项记录，分别展示用户等待时间和后台学习耗时。终态与学习任务持久化后即可回报，再由可恢复的后台任务学习。[终态字段](../../engine/src/execution/loop.ts#L1206) · [执行顺序](../../engine/scripts/host/engine.ts#L555) · [反思费用](../../engine/src/memory/reflect.ts#L189) · [宿主记账](../../crates/loop-core/src/phone_task/session.rs#L133)
- 从代码看，裁判不可用时 `recordReuse` 跳过 Playbook 计分，`learnFromRun` 仍把运行的 fail 传给技能统计。对实际带有 `via_skill` 且版本匹配的技能，这会增加失败数。应给执行质量、结果可核验性和可学习性各自记结论。裁判故障可排队复核，避免把服务故障记到技能名下。[流程回写](../../engine/scripts/host/engine.ts#L1001) · [技能回写](../../engine/scripts/host/engine.ts#L700) · [技能判定](../../engine/src/skills/outcome.ts#L24) · [使用统计](../../engine/src/skills/manager.ts#L444)

## 4. 引进顺序和验收办法

| 顺序 | 借鉴机制 | 在 LOOP 上的验收用例 |
|---|---|---|
| 第一批 | Pi 保留工具结果后续请求，Codex 收齐在途结果，OMP 标记未执行 | 工具前后分别注入 400、429、断流和丢回执。一次写入意图最多产生一次实际写入。用户明确要求的两次独立写入均能完成，日志与实测一致。 |
| 第一批 | Claude Code 的停止验收，复用 LOOP 视频核验和任务证据 | 缺表格、空文件、旧文件、字段不符、文本查询、用户指定路径分别验证。前四项不能报成功，后两项按各自条件验收。所有强制条件通过后才写 `verified`。 |
| 第二批 | OMP 跨轮纠偏和过期编辑检查，Pi 可调整的下一轮上下文 | 对照原地卡住、两页往返、真实翻页、切回同名控件、最后一步刚好达标。复用 Rust `same_target`，给技能补上“预期到达页或状态变化”。页面过期要重新定位。若动 JSON-RPC 契约，两端同步并覆盖旧数据。[现有点击核对](../../crates/loop-core/src/engine_host.rs#L521) · [技能定位](../../engine/src/execution/skill-planner.ts#L9) · [流程后验](../../engine/src/execution/playbook-planner.ts#L76) |
| 第三批 | OMP 可选顾问与后备路由，Claude Code 独立目标评估 | 只在证据冲突或持续无进展时，让获准的另一模型审阅缺项和下一步。先对比同模型独立上下文、不同模型、仅规则三组。用额外成功任务数和增量费用决定是否启用。限流可按既有授权选备用路由，页面证据缺失优先补采。[现有模型重试](../../engine/src/models/router.ts#L55) · [现有角色](../../engine/src/models/config.ts#L36) |

### 怎样确认成功率确实提高

1. **建立对照**。固定本提交和候选版、设备、App 版本、账号、起始页、模型、截图权限、时间及费用上限。用 M1 九项只读任务做首轮配对，轮换运行次序，冷启动与有本地经验分别统计。另建故障回放组覆盖第 3 节情形。小样本逐项列出胜、负、平及失败原因，重复运行要记录波动。[冻结用例](../../engine/eval-dev/m1/echo-hand-m1-readonly.yaml) · [评测规程](../../engine/eval-dev/m1/正式评测规程.md)
2. **使用同一外部判据**。同一个模拟任务，`shadow` 发两次决策请求即返回成功，`chat` 还要请求裁判。现有 `loopd eval` 会另跑任务检查并记录 `false_done`。保留这些检查，同时在桌面只读路径复跑并独立核对屏幕、逐字段结果或生成物。动态内容以当次取证为准，模糊案例盲审。[入口差异](../../engine/scripts/host/engine.ts#L509) · [外部检查](../../crates/loopd/src/eval.rs#L502)
3. **按任务计分**。主指标为独立判定通过且无需人工接管的任务数除以全部纳入任务数。另报首轮通过率、假完成率（自报完成里外验失败的比例）、误驳率（外验成功里被系统判失败的比例）、恢复率、重复写入次数、P95 耗时和每个独立成功任务的总费用。取消、环境故障、不可核验各列数量，保留原始分母。新增错误提交或回放出现重复写入时停止扩大试点。[现有观测入口](../LOOP_CONSOLE.md#loop-lens)
4. **历史数据只用于选题**。早期 31 个已标注案例中，执行故障 15、环境因素 10、感知问题 4、裁判误判 2。另一次小红书五项计数实验中，调整列表合并和首尾确认后，记录从 1/5 到 4/5。这些记录支持优先测试执行和取证。历史 M1 两轮 shadow 为 5/9、4/9，跨轮更换设备，旧对照入口后来也有变动。当前版本的真机成功率和改动收益仍待配对测量。[历史归因](../../engine/doc/真机探路记录.md#L452) · [计数实验](../../engine/doc/真机探路记录.md#L411) · [M1 汇总](../../engine/eval-dev/m1/记录.md#L417) · [入口变更](../../engine/HANDOFF.md)

### 改动前的验证范围

离线回归共 207 项通过。Agent 侧运行 `bun test src/single-loop.test.ts src/chat-context.test.ts src/phone-chat.test.ts computer/codex/task.test.ts`，52 项。Engine 侧运行 `node --test src/execution/loop.test.ts src/models/models.test.ts scripts/host/engine.test.ts`，155 项。第 3 节的边界实验在这些测试之外，使用 Pi 的 `createFauxCore`、模拟 app-server 通知、`FakePhone` 和拦截 fetch 的 `desktop(t)` 夹具，未接入真实账号、在线模型或设备。[对话夹具](../../agent/src/single-loop.test.ts) · [手机夹具](../../engine/src/execution/loop.test.ts#L24) · [RPC 夹具](../../engine/scripts/host/engine.test.ts#L597)

## 5. 实施与复核记录

基线 `02492df`，手机引擎与宿主候选 `9a31499`，电脑交付候选 `a0f1271`，批次评测候选 `a8f68ea`。第 2、3 节保留基线行为和复现条件，本文档中的代码行号取自调查时的版本。

| 借鉴机制 | LOOP 落点 | 已验证边界 |
|---|---|---|
| Pi 请求接续与独立读并行 | [对话执行](../../agent/planner/harness.ts) · [重试](../../agent/models/retry.ts) | 重试保留已执行操作、工具回执和累计用量。混合写批次串行。两次不同写入均可执行，连续限流后仍能查到两条回执。截断动作经一次重新决策。 |
| OMP 重复纠偏与按需换路 | [手机执行](../../engine/src/execution/loop.ts) · [模型路由](../../engine/src/models/CONTEXT.md) | 同参无新增读取、原地卡住、跨页循环、最后一次动作达标、提交后丢回执、超时参数变化均有覆盖。顾问和后备路由由配置显式启用。 |
| Claude Code 停止验收与独立复核 | [目标验收](../../agent/planner/chat.ts) · [手机裁判](../../engine/src/models/judge.ts) | 工作单未完成、缺外部回执不能报完成。证据不足时按字段来源帧补查一次。仅授权截图时，模型请求去掉控件标签、输入框内容和原始纠偏反馈。 |
| Codex 交付证据与中断恢复 | [文件回读](../../agent/computer/codex/delivery.ts) · [恢复](../../engine/src/execution/recovery.ts) | 纯文字、路径、空文件、历史版本、表头、行数和多行 CSV 分别核对。绑定手机来源的 CSV、TSV、XLSX 在本机用源值填充模板，再逐行核对。可修正的普通本地文件在原会话最多补作一次。续做核对账号、设备、目标和剩余额度，从原控件树重建清单，截图补录项需要重新取证。 |
| 后台学习与分账 | [引擎队列](../../engine/scripts/host/engine.ts) · [宿主记账](../../src-tauri/src/idle.rs) | 反思与失败研究分开领取，最多各两次作业。单次模型调用含重试共用 120 秒，宿主 RPC 上限 150 秒。先持久化费用回执，宿主去重写账后确认，丢失确认时重送同一回执。 |

### 复核结果

- Agent 463 项、Engine 914 项、Cloud 46 项通过，Cloud 含本机 HTTPS 网关。Rust 工作区默认测试汇总 896 项通过、48 项按仓库设置忽略。另行启用其中 10 项并全部通过，包括 5 项 Rust 与 Node 模拟手机联调、2 项 Chrome 隔离工作流、1 项双机只读查询与报告导出、1 项本机 Cloud 汇总接收和 1 项小红书配对搜索。各子包和调试台类型检查、Web 构建、两个 macOS arm64 二进制的启动握手与引擎规则验签通过。Web 构建有两个分块超过 500 kB 的提示。
- Chromium 配合模拟宿主验证三组页面脚本，覆盖排队、停止、接管、恢复、失败返回、工作单、结果和审批。[手机路径](../../scripts/smoke-phone-reliability.py) · [工作单](../../scripts/smoke-task-progress.py) · [对话结果](../../scripts/smoke-chat-results.py)
- [同一模拟屏幕三组对照](../../engine/scripts/host/engine.test.ts)各包含一次已到设置页、一次仍在首页却自报成功。用终点 Activity 外验。shadow 路径接受了两次自报，桌面路径的同模型独立上下文和显式另一模型均按预设判词拒绝了错误声明，每次多 1 个请求，夹具计价 0.001 美元。该对照验证请求、判词处理及计量，真实模型判断能力待测。
- 小红书 9.49.0 真机搜索在早期版本及最终手机候选各运行 8 次，两批分别通过 8/8。每次输入一次，终点核对、候选命中和撤回检查均通过。本机脚本提供模型响应，费用缺测。第二批完整用时 149.83 秒，数据集 `set-a4d518469b1e987f`。三个配对都减少了一次模型决策，其中两对耗时略增。样本限于同一台设备、同一搜索场景。[设备用例](../../crates/loop-core/src/engine_host/first_use_test.rs)
- 使用 openpyxl、XlsxWriter、python-docx、python-pptx 和 Python csv 生成 6 份真实格式样本。修复数字字符引用造成的中文表头误驳后，6 份均通过。用独立库重新读取 4 份表格，核对中文、XML 特殊字符、数字单位及公式形文本。另用编译后的 Agent 经 JSON-RPC 对接模拟 Codex，确认清单值在本机回填，Excel 回读一致。[交付回归](../../agent/computer/codex/task.test.ts)
- 用基线与候选代码离线解析同一批历史 M1 数据，共 36 条轨迹、340 帧、680 个内容哈希、405 次决策和 295 个动作回执。候选追踪到 74 个字段来源。两版页面指纹匹配数、规则接受与清单完整性判定均一致。历史数据不能测量新决策会选哪一步。

### 最终手机候选的只读配对

A、B 先用不同关键词各执行一次，耗时 11,600 和 11,705 毫秒。下表只统计相同关键词的三组配对，按设备用例的实际执行顺序列出。C 命中候选流程，D 为独立空白分区。

| 顺序 | C 决策次数 | D 决策次数 | C 耗时（毫秒） | D 耗时（毫秒） |
|---|---:|---:|---:|---:|
| C1 → D1 | 3 | 4 | 11,981 | 12,934 |
| D2 → C2 | 3 | 4 | 14,088 | 13,833 |
| C3 → D3 | 3 | 4 | 14,913 | 14,823 |

### 配对准备及指标口径

基线 `02492df` 和候选 `a8f68ea` 分别从提交快照构建 `loopd`，各自使用同一提交的 Node 引擎和共享代码。两组的冻结题集、已知难题及引擎依赖锁文件一致，逐版本核对 559 个 Git 文件并通过 JSON-RPC 握手。下表的测试数量来自各版本自带的评测、RPC、模型错误和执行循环用例。

| 提交 | 本机 loopd SHA-256 前 16 位 | 宿主评测测试 | 引擎相关测试 |
|---|---|---:|---:|
| 02492df | 38d5ef1c6c112960 | 9/9 | 107/107 |
| a8f68ea | d945d9848872dfe9 | 10/10 | 121/121 |

- `machineUnassistedRate` 统计终态成功、机器检查通过、无人协助、无未知动作结果且未标记环境异常的次数，占已运行样本的比例。`independentRate` 另要求全程技能回放成功。批次缺题时仍要报告 `notRun` 并按原定分母复核。
- `falseDoneRate` 的分母是终态为 `done` 的次数，分子是其中未通过机器检查的次数。端到端验收还需逐题复核页面证据。`costCnyPerMachineUnassisted` 将整个批次的人民币费用除以无需人工协助且通过机器验收的任务数，费用缺测或分母为零时返回空值。
- `modelAttempts` 等于逻辑调用数 `modelCalls` 加模型重试数 `modelRetries`。设备断线后的整题重跑单独计量。缺少重试数据的旧记录不能按零次重试合并。[批次报告](../../crates/loopd/src/eval.rs)

### 获授权在线配对结果

已获授权将测试设备截图和控件树发送至 `api.callfansai.com`，使用冻结 9 项只读题集和 `deepseek-v4.1-flash-1214`，固定 Android 15、抖音 40.7.0、小红书 9.49.0、账号、设备及截图授权。基线宿主为 `02492df`，候选宿主为 `64bda56`。两个版本分别独立构建并核对了 559 个 Git 文件及 JSON-RPC 握手。两次候选启动路径错误保留为未运行原件，不计入任务分母。

| 版本 | 第一轮 | 第二轮 | 两轮合计 | 平均通过率 | 总费用（美元） | 费用缺测 |
|---|---:|---:|---:|---:|---:|---:|
| 基线 `02492df` | 7/9 | 7/9 | 14/18 | 77.78% | 0.16752834 | 0 |
| 候选 `64bda56` | 7/9 | 8/9 | 15/18 | 83.33% | 0.17423262 | 0 |

候选相对基线多通过 1 项，提升 5.56 个百分点。两版的无人协助机器通过率与最终通过率相同。候选终态为 `done` 的任务没有外验失败。候选失败集中在抖音账号主页的动态目标和小红书清单连续性，部分失败来自模型输出截断后达到重试上限。基线第二轮的小红书清单也失败，说明该任务受页面连续性和模型波动影响明显。批次报告保存于本机 `output/m1-agent-0b659ce/paired-live-64bda56`，含每题的 `reset.json`、`host-audit.jsonl`、轨迹和报告。

该配对测量证明候选在这组冻结任务上取得了小幅提升，但样本量为 18 个等权运行，不能外推到所有平台或模型。费用按照模型回传用量和配置单价计算，服务商账单可能不同。之后的 `580e3a8` 和 `0ba7637` 版本分别复跑了候选两轮，结果受模型截断、动态页面和清单连续性影响回落。`c923ceb` 和 `31ae3ae` 又修复了带后缀控件标签的当前帧重定位，均通过离线执行回归，最新 Engine 全量为 914/914，但自动审批没有允许在原 36 次之外增加真机样本，因此缺少这些提交的在线外验。

### 待测范围

固定 36 次在线配对已经完成，结果和原始材料保存在本机评测目录。后续版本 c923ceb 与 31ae3ae 只完成了离线验证，自动审批不允许在原 36 次之外继续发送已登录设备的截图和控件树，因此尚无这些提交的真实在线成功率、假完成率、P95 或每成功任务成本。不同真实模型的对照还需要第二条获准路由。[只读评测规程](../../engine/eval-dev/m1/正式评测规程.md)

旧调用省略文件清单时依靠自然语言推断输出格式。普通内容解析上限为 64 MiB，PDF 核对文件头尾，视频核对文件和视频流。任务要求的内容质量、公式语义与额外验收条件仍需相应证据。
