# Skydive 为什么快，LOOP 操作手机先改哪里

2026-12-26 · 代码对照 `755508c`，真机记录来自 `9b3c17c` 和 `cc01bc1`。本文用历史轨迹做离线复算与回放。

**先让“向上滑一次”在本地完成，再让“搜索后停在结果页”按页面状态往前走。** 两者分别检验用户说完多久看到手机动、连续操作要等多少轮模型。LOOP 已有常驻读屏、投屏控制、搜索直达和动作网关。36 次成功点按中，设备执行中位数 232 ms，从引擎开始执行到记下结果却要 7.02 秒。[真机记录](../../engine/eval-dev/m1/2026-12-26-loop-readonly-paired.md) · [动作计时](../../engine/src/execution/loop.ts#L849)

## Skydive 公开了哪些实现

OpenAI 公开描述了三个可以重叠的阶段。桌面视频持续送入模型，鼠标动作进行时也能观察。语音以音频 token 流直接输入，用户还在描述任务时就能开始第一步。动作执行前仍有实时检查，用户输入可抢占。页面加载和应用渲染仍由应用决定。官方没有在这里公布帧率、每步绝对时延或可复用的内部模型接口。[OpenAI《Meet Skydive》](https://openai.com/index/meet-skydive/)

同一模型相对原有 ChatGPT Computer Use（GPT‑6.1 Terra Fast），新信息出现到点击的反应速度在 Default / Fastest 档分别提高 17 倍和 26 倍。OSWorld 2.1 整任务耗时约从 11 分钟降到 2 分钟，准确率相近。两组数字分别度量视觉反应与桌面任务，LOOP 的收益需要另测。[官方测量说明](https://openai.com/index/meet-skydive/)

## 六个开源项目如何缩短响应时间

- **Freefall** 在非实时语音路径收到首块音频时预热供应商和连接。明确的短命令先匹配本地语法，复杂句回退规划。命中时使用同一动作入口，仍检查模式、当前帧和客户端回执，滚动还要看到屏幕位移。LOOP 可将“向下滑一屏”和“打开指定应用”编译为受现有网关约束的原子动作，末尾有额外要求的句子交回规划器。[预热](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/server/session.py#L700-L786) · [语法范围](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/instant.py#L1-L28) · [分流](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/server/session.py#L1442-L1468) · [执行及验证](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/server/session.py#L1900-L1936)
- **Freefall 的等待策略** 排除光标和动作前已经在变化的区域，用加载标记、转圈、弹窗与新帧判断是否继续。中间置信度多检查一次，每步有时间上限。短视频页面可看目标列表锚点、搜索框焦点和结果变化，避免整屏动画让等待无法收敛。[信号过滤](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/brain/settle.py#L190-L258) · [判定及上限](https://github.com/walidboulanouar/freefall/blob/855d3eeb535fd69f07bb223c2dac695e5e71addf/src/freefall/brain/settle.py#L347-L389)
- **Anil-matcha/open-skydive** 在模型流中按完整命令行解析，异步启动逐条检查，由单队列顺序执行，拒绝不合法的行。出现意外画面变化时可打断重规划。迁到 LOOP 时，首个通过校验的完整动作可以提前处理，跨页后的目标需要重新绑定。[流式消费](https://github.com/Anil-matcha/open-skydive/blob/c8b7d2a9c4631a951a42b41f5e0f4f7d28779de5/src/openskydive/brain/loop.py#L792-L875) · [最终放行](https://github.com/Anil-matcha/open-skydive/blob/c8b7d2a9c4631a951a42b41f5e0f4f7d28779de5/src/openskydive/brain/loop.py#L532-L536) · [意外变化](https://github.com/Anil-matcha/open-skydive/blob/c8b7d2a9c4631a951a42b41f5e0f4f7d28779de5/src/openskydive/brain/loop.py#L958-L1015)
- **DeskDive** 的 macOS 读取路径复用匹配的采集流，针对每次请求设时间屏障，只接收时间范围内的完整帧。手机端可复用连接与采集器，但动作后的校验要有同一时间基准下采集的新证据。若用手机时间戳，需先映射两端时钟，或由设备侧回传动作序号。[帧新鲜度](https://github.com/lymvista/DeskDive/blob/9861b69dd7d736c3c7dc5e8b8a0b31c87c74c6c0/src/desktop/macos/observation_stream.m#L10-L33) · [流复用与等待](https://github.com/lymvista/DeskDive/blob/9861b69dd7d736c3c7dc5e8b8a0b31c87c74c6c0/src/desktop/macos/observation_stream.m#L284-L329)
- **Opensky** 的 Realtime 适配器在开口时抢占上一轮并预取画面，每次采样后约 350 ms 再取一次，保留最新预览，话音提交时只复用 500 ms 以内的预览，预取阶段最多上传首尾两帧。这能让只接受静态截图的供应商受益。另一条本地路径用停顿覆盖部分转录时间，静音约 120 ms 可提前转录，260 ms 时才确认完整短命令，用户续说就丢弃提前结果。模型路径会等待更长的停顿。[Realtime 源码](https://github.com/saadkamal/opensky/blob/987c88ba4851cf0e53404158f87614539c960e7f/app/realtime.js#L232-L312) · [本地语音路径](https://github.com/saadkamal/opensky/blob/987c88ba4851cf0e53404158f87614539c960e7f/docs/fast-voice.md#L57-L72)
- **Rikinshah787/open-skydive** 让模型把特定目标检测交给本地循环。它直接采集原始帧、扫描色块、跟踪目标、汇报结果。LOOP 可借鉴这种分工，让本地代码等待输入焦点、分类选中和列表更新。[本地循环](https://github.com/Rikinshah787/open-skydive/blob/46fe94cad2afa7d3a8fcd70a3fbde533332a120d/src/reflex.rs#L1-L40)
- **SkyPhone** 提供 Android 对照。每台设备有独立会话、坐标映射、停止信号和 scrcpy 控制句柄。点按把按下和抬起一起送到同一写入队列。LOOP 可复用自己的投屏会话，把触控入队、写出、手机画面变化分开计时。[会话](https://github.com/qybaihe/skyphone/blob/11f5fa9bb5d2307951ba4b7379042c2b0db38082/src/session.rs#L12-L75) · [写入](https://github.com/qybaihe/skyphone/blob/11f5fa9bb5d2307951ba4b7379042c2b0db38082/src/scrcpy/control.rs#L579-L631) · [点按](https://github.com/qybaihe/skyphone/blob/11f5fa9bb5d2307951ba4b7379042c2b0db38082/src/scrcpy/control.rs#L902-L912)

Opensky 作者报告“滚动”从最后一个有声音频块到测试窗口出现匹配像素的中位数为 266 ms，单独使用 Whisper 为 267 ms。测试使用 M3 Max、合成英语、离屏 Electron 窗口，每组 10 次暖测，未经过硬件麦克风、系统输入注入或远端视觉规划。这个例子支持先做本地短命令实验，无法证明开源版与 Skydive 在通用任务上等速。[测量方法与限制](https://github.com/saadkamal/opensky/blob/987c88ba4851cf0e53404158f87614539c960e7f/docs/fast-voice.md#L73-L89)

## LOOP 的时间花在哪里

同一台 Android 15 上 9 道只读题、两个版本各两轮，共 36 次。已核对四份报告的摘要、405 条模型记录、295 条动作回执和 232 组宿主审计。两版单题中位数分别为 76.84 和 73.59 秒，人工复核分别通过 11/18 和 13/18。以下用有设备计时的新版 cc01bc1 拆分，含失败试次和要求浏览两分钟的任务。影子评测从桌面冷启应用、空白知识库开始，未计语音、对话分派和聊天末端的独立裁判。正常聊天可由宿主先启动目标 App，部分搜索能走直达。[评测及原始数据索引](../../engine/eval-dev/m1/2026-12-26-loop-readonly-paired.md) · [宿主启动](../../crates/loop-core/src/engine_host.rs#L1505) · [聊天核验](../../engine/scripts/host/engine.ts#L610)

| 可相加的耗时分段 | 新版 18 次合计 | 占比 | 其中 4 次搜索停页 |
|---|---:|---:|---:|
| 模型请求，含路由累计的各次尝试 | 782.83 s | 46.4% | 83.48 s |
| 非等待动作的设备执行计时 | 55.04 s | 3.3% | 11.50 s |
| 宿主审计区间扣除设备执行，含派发前重读和检查 | 158.03 s | 9.4% | 34.31 s |
| 非等待动作在审计区间之外的时间，含动作后观察、补读和通信 | 378.18 s | 22.4% | 46.36 s |
| 固定等待设定值及条件等待实耗 | 48.77 s | 2.9% | 13.50 s |
| 等待动作的其余时间，含等待后读屏 | 172.07 s | 10.2% | 42.37 s |
| 其余时间，含首帧、启动、收尾和计时差 | 90.84 s | 5.4% | 16.16 s |
| 合计，按原始精度汇总 | **1,685.75 s** | **100%** | **247.66 s** |

四次搜索均通过复核，中位数 **60.31 秒**。逐次做静态估算，假设动作、等待、重试次数相同，把每次模型耗时减半，中位数仍为 **50.96 秒**。另一组从稳定首页开始的小红书真机试验使用本机脚本，复用首步后中位数仍有 17.93 秒，对照为 19.06 秒，每组 3 次，起点和执行器均与影子评测不同。[搜索记录](../../engine/eval-dev/m1/2026-12-26-loop-readonly-paired.md) · [本机脚本对照](../../docs/plans/2026-12-25-loop-continuous-learning/devices.md)

### 一次点按为什么能花七秒

36 次成功点按累计 **265.15 秒**。宿主审计内扣掉设备执行是 129.66 秒，设备执行 8.91 秒，审计区间外的观察、通信等开销 126.59 秒。引擎动作耗时中位数 7.02 秒、P95 为 12.49 秒，模型决策另计。以新版第一轮抖音搜索进入搜索框的点按为例，12.490 秒中宿主审计占 7.836 秒，内含设备执行 0.507 秒，余下 4.654 秒主要在动作后。另有 15 次被拒点按，13 次因没有符合条件的节点。[宿主派发](../../crates/loop-core/src/engine_host.rs#L278) · [只读网关](../../crates/loop-core/src/gateway.rs#L285) · [动作后验证](../../engine/src/execution/loop.ts#L920)

1. 引擎常规观察请求 `both`。Rust 已并发取 PNG、控件树和前台，耗时受最慢分支影响。读树优先走常驻 Reader，每次仍遍历节点。截图使用 ADB `screencap -p`，再经 Base64 和 JSON-RPC 返回。[设备观察](../../crates/loop-device/src/device.rs#L485) · [截图与读树](../../crates/loop-device/src/device.rs#L237) · [Reader](../../crates/loop-device/reader/src/com/loop/reader/Reader.java#L189) · [RPC](../../engine/scripts/host/engine.ts#L1462)
2. 点按前宿主再取图和树，核对目标。只读网关派发前还会再读树。普通聊天委托的网关条件不同。点按、滑动目前走 shell input，文字可走 scrcpy。动作后引擎取新观察，有条件地补读，并把结果传给下一步复用。[目标校验](../../crates/loop-core/src/engine_host/target.rs#L57) · [网关](../../crates/loop-core/src/gateway.rs#L285) · [输入](../../crates/loop-device/src/device.rs#L555) · [观察复用](../../engine/src/execution/loop.ts#L472)
3. 新版 33 次等待里，32 次指定 1.5 秒，计入等待后读屏后这 32 次中位耗时为 5.89 秒，另一次用了条件等待。18 次启动后首条观察的 Activity 都仍是桌面，17 次下一步请求等待，仅决定这 17 次等待就有 21 条模型记录、累计 31.88 秒。此处受影子冷启动影响。[等待逻辑](../../engine/scripts/host/engine.ts#L1509) · [可用条件](../../crates/loop-core/src/engine_host/wait.rs#L15)

### 40 次同屏重问

新版 207 条模型记录的输入摘要均标记带图。40 条带“重问”标记，紧邻前一条模型记录且画面引用相同，累计 **133.12 秒**，已含在模型时间里。用当前 `parseDecision` 离线重放引发重问的前一条输出，19 条为 DSML 调用标记、缺少 JSON 对象，19 条的 action 不合约定（15 条嵌套对象、4 条缺字段），另 2 条能解析出点按但当时找不到目标。前 38 条对应的后续重问累计 **116.76 秒**。能节省多少仍需对照。[模型输出约定与解析](../../engine/src/models/planner.ts#L305) · [模型客户端](../../engine/src/models/pi-client.ts#L74)

## 离线验证，搜索到哪一步可以本地判断

用当前 `Perception` 和 `rankedScreen` 读取四批次 340 帧控件树。8 次搜索停页共 63 帧。对这两道冻结题临时组合以下判据。[任务原文](../../engine/eval-dev/m1/echo-hand-m1-readonly.yaml) · [页面解析](../../engine/src/device/perception.ts#L77) · [结果卡片](../../engine/src/device/ranked-screen.ts#L17)

- 核对前台包和对应 Activity，排除弹窗、取景页。屏幕顶部 1/5 内唯一同词节点，抖音为 EditText，小红书为 TextView。其下、屏幕顶部 1/4 内有唯一已选中的“综合”。
- 对应类型的结果卡片里至少有一条可读标题。12 帧满足顶部词和分类，10 帧同时有卡片。被排除的两帧是小红书刚切页时的过渡画面。其余 277 帧用各自平台的冻结搜索词检查，命中 0 次，这些样本多为其他任务或其他关键词。
- 8 次终屏全部命中。抖音题还指定必须输入目标词，追加核对同次 `act.input` 请求和成功回执后，7 次符合要求，基线第二轮点历史词的一次被排除，和原人工复核一致。新版第二轮抖音第 33 和 38 帧均命中，卡片标题却完全换了一批。只要求停页可以先报告已到达，要读前五名还需复核列表刷新和跨屏连续性。[清单连续性](../../engine/src/execution/ranked-results.ts#L99)

新版 4 次从首次命中且满足输入要求到 `RunFinished` 共 22.11 秒，其中 5 条模型记录合计 16.24 秒，另有一次等待。可在此处尝试本地验收。该判据由这批样本归纳，需用新词、无结果、同词旧列表、其他版本和弹窗独立验证。当前 `searchLanding` 用于导航，抖音有焦点时会保守退出，小红书直达的是搜索框。上述验收条件应按任务类型单独判断，避免放宽导航的点击条件。[导航逻辑](../../engine/src/execution/navigation.ts#L14) · [应用路由](../../crates/loop-device/src/device.rs#L808)

## 建议的实施顺序

### 第一轮，让手机尽快动起来

1. **从真实入口计时。** 记录末个有声块、听写结束、用户提交、任务登记、宿主派发、首个相关画面变化、目标达成和核验结束。设备已有 `screencapMs / dumpMs / foregroundMs / totalMs`，沿用现有字段，另在宿主分别记录派发前检查和每次补读。当前轨迹帧龄固定为 0、图树时间差为空，历史数据无法分离截图和读树各占几秒。[现有计时](../../crates/loop-core/src/engine_host.rs#L50) · [轨迹](../../engine/src/execution/observation-record.ts#L21)
2. **用户说话时开始准备。** LOOP 桌面听写在一句结束后交给对话，免提模式按唤醒词和结尾“发送”判断提交。已明确设备且处于手机控制会话时，可并行预热 Reader、复用投屏、准备引擎。中间转写只更新候选，用户改口就撤销候选。预取画面留在本机，外发继续受模型授权约束。[听写](../../src/loop/desktop/voice.ts#L39) · [提交条件](../../src/loop/desktop/model.ts#L112) · [送入对话](../../src/loop/desktop/Canvas.tsx#L114)
3. **先支持两个完整短句。** 对设备与应用唯一、指令完整的“只打开小红书”“向上滑一次”，在对话模型前匹配，复用 `phone_task` 的登记、设备占用、接管、审计和回执。已有 `launchOnly` 双次前台验证，优先缩短启动后的轮询并复用满足条件的新观察。单次滑动本地规划，按目标容器锚点验证位移，到底就报告未移动。“上滑一次，读出标题”也能命中现有 `singleSwipe`，因此它只适合限制次数，路由必须检查完整语义。多设备歧义、否定、追加目标交给正常规划。[任务入口](../../agent/prompts/modules.ts#L11) · [短句条件](../../engine/src/execution/completion-criteria.ts#L136) · [启动验收](../../engine/src/execution/loop.ts#L509) · [接管](../../src-tauri/src/phone_task_cmds.rs#L330)

### 第二轮，减少每次搜索的串行往返

1. **按目标等待，命中时带回证据。** 在启动、搜索入口、输入和结果页之间由本地逻辑依次判断目标包、同一输入框聚焦、内容相符、目标词与分类和结果卡片就绪。将已有 `device.waitUntil` 前移到已知转场，命中后复用合格新树，必要时补一张图。当前等待只返回状态、次数和时长。协议扩展要同步 Rust 和引擎，补两端测试，旧宿主走原观察路径。超时、弹窗、窗口变化交回原规划器。[等待实现](../../crates/loop-core/src/engine_host/wait.rs#L122) · [协议](../../engine/src/shared/protocol.ts#L297)
2. **合并一次派发前的重复采集。** 针对定位唯一的低风险动作，在宿主网关内做一次新观察，供目标一致性、人工关口和提交检查共同使用。绑定设备、前台窗口、屏幕方向、动作 ID 和接管代次，仅本次消费。布局变化、树不完整、图树错位则重新观察。动作后证据独立采集。现有 RPC 投影和点按尺寸校验依赖 PNG 头，先在宿主内部合并，再引入有可信尺寸的轻量观察。[尺寸来源](../../crates/loop-core/src/engine_host.rs#L50) · [目标一致性](../../crates/loop-core/src/engine_host.rs#L305) · [网关](../../crates/loop-core/src/gateway.rs#L285)
3. **让常见搜索少走页面。** 在明确执行且用户允许的路径，沿用内置应用路由。直接调用现有函数时，“在抖音搜「猫咪」”可命中结果直达，“在抖音搜猫咪”没有命中。可在任务登记前将无歧义口语拆成应用、查询词和限制，保留原文。要求实际输入时走输入框，已有结果符合时直接核验。小红书只直达搜索框，随后按焦点和文本确认输入。搜索和翻页可复用已验证的短导航，写入结果未知时停止重发。[路由选择](../../engine/scripts/host/engine.ts#L980) · [搜索语义](../../engine/src/execution/navigation.ts#L14) · [宿主限制](../../crates/loop-core/src/engine_host.rs#L1459)
4. **缩短模型决策。** 给明确支持结构化输出的路由试用单动作 schema，把当前页可用动作和候选控件编号限制在可验证范围。普通兼容端保留现有 JSON 检查。对格式错误统计模型、错误类型与耗时，避免把嵌套对象或 DSML 文本猜成点击。优先用控件树，缺图标、目标歧义、布局陌生时补图。现有 SDK 已流式接收但等待最终消息，可先用流式候选预取证据，截断、取消、目标失效都丢弃候选。[模型调用](../../engine/src/models/pi-client.ts#L74) · [规划](../../engine/src/models/planner.ts#L141)

### 第三轮，复用持续画面和控制连接

在活跃任务内订阅已有 scrcpy 视频，增加本地解码和最新帧缓存，静止降频，动作后短时提高采样。绑定设备、会话代次、方向、尺寸和采集时刻。手机帧时间与宿主时间先建立映射，无法证明动作后采集就重新取证。流用来发现变化，控件树验证语义。对已连接且坐标变换可靠的会话，试用同一控制队列派发完整手势。接管时清掉未派发动作，已写出但断线的动作先核实结果。设备操作只占总耗时 3.3%，单独替换点击传输的总收益有限。[投屏订阅与触控](../../crates/loop-device/src/scrcpy.rs#L144) · [当前设备动作](../../crates/loop-device/src/device.rs#L555) · [中止和未知结果](../../engine/src/execution/loop.ts#L848)

## 验证方案与复算口径

建议首轮目标为热会话“向上滑一次”从语音末尾到可见位移 P50 ≤ 1 秒、P95 ≤ 2 秒。搜索停页在同起点下整项 P50 降低 30%，同时检查 P95、成功率、误报、重复动作和费用。数字为实验目标。固定设备、应用版本、连接方式、模型与起始页面，冷启动和已在前台分组，每组新旧版本交替各跑 30 次。保留失败试次。先测文本，再测真人中文语音，另测改口、手动接管、同词旧结果、断线和跨应用。用户指定的浏览时长单列。原九题继续按冻结规程复核，另跑真实聊天入口，覆盖直达和末端裁判。[原规程](../../engine/eval-dev/m1/正式评测规程.md)

复算使用归档索引的四份 `report.json`，读取各题 `engine/trajectory/account/*/runs/*/events.jsonl` 和 `host-audit.jsonl`。按 `causation_id` 关联请求与回执，非等待动作按顺序核对宿主同一 sequence 的开始、终态和时间边界。模型取 `latency_ms`，动作取 `duration_ms`。后者已含 `device_ms` 和动作后观察，分解时先减去宿主审计区间，再从审计区间中分出设备计时。条件等待的 767 ms 只计入等待。固定等待按设定值，计时调度差留在余项。P95 取最近秩，各阶段中位数不可相加。[归档索引](../../engine/eval-dev/m1/2026-12-26-loop-readonly-paired.md#复查入口) · [路由计时](../../engine/src/models/router.ts#L73) · [事件定义](../../engine/src/trajectory/events.ts#L148)
