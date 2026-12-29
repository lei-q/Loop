# SMA 流程集成方案（sma_autoui）

> 当前集成以 [共享注册表](../sma-mcp/plugin/sma_script_specs.json) 为准。上游 86 个业务脚本中，Threads 登录和 Everleagues 注册充值由人工处理。其余 84 个脚本随包分发。小红书文字卡片及小红书、抖音的关键词养号与点赞养号复用上游脚本，分别绑定参数、授权和回执。历史真机验收见下文。
> 组件来源：<https://gitee.com/callfans/sma_autoui>（本地 `~/PycharmProjects/sma_autoui`，wheel `dist/sma_autoui-1.5.0-py3-none-any.whl`，脚本在 `script/`）。

## 更新时同步技能

1. 更新前记录上游提交、未提交变更和当前 LOOP 插件版本。对比上次引入版本到新版本的完整差异，记录上游提交号或包版本。包括共享基类、运行库、文档、配置、移除及改名的入口。仅有打包文件时，明确比较范围。
2. 对照源码、注册表、桥接执行和回执逐项核对。先同步已审阅脚本、注册表、bundle、依赖和必要的适配，再运行下方第一条检查。脚本指纹不同、字段定义改变或依赖变化时，即使可选字段名相同也要复查默认值、授权、组合和实际行为。
3. 核对 `sma-mcp/plugin/skills/` 的说明和 `skills/conversation/execution/phone-operation/SKILL.md` 的用法与索引。新增平台要加查阅入口，删除平台要清理失效引用。手写案例与平台表分开维护。确认后才刷新表格和 `sma-mcp/skill-inputs.json`，检查生成差异，普通模式重新测试。只改上游文档等未进入插件的内容时，依靠第 1 步的完整差异检查。
4. 在更新说明中列出版本差异、哪些技能改了、哪些无需调整及原因、测试结果和未验证范围。设备验证和安装情况单独说明。

在仓库根目录用 PowerShell 执行。第一条只检查，发现差异先按以上步骤核对，确认后再执行后续命令。

```powershell
cargo test --locked -p sma-mcp --lib skill_references_match_chat_catalog
$env:UPDATE_SMA_REFERENCES = '1'
try { cargo test --locked -p sma-mcp --lib skill_references_match_chat_catalog }
finally { Remove-Item -LiteralPath Env:UPDATE_SMA_REFERENCES }
cargo test --locked -p sma-mcp
bun test ./agent/src/sma-priority.test.ts ./agent/src/sma-spec.test.ts
```

## 官方插件

桌面端首次启动自动安装随包提供的 SMA。以后启动时先同步已启用的官方副本，再载入脚本清单。保留原环境目录、对话和手机任务开关及已审核排程。已有任务仍需核对平台、应用、媒体类型和动作授权。用户另行导入的插件仍需授权，不随桌面版自动替换。

停用或卸载后原生手机操作仍可用，重启不会自动开启或重装。可在「设置 → 设备与云机」查看进度、取消安装、重试或重新安装。已停用或待授权时，点击「管理插件」处理。

桌面端负责 ADB，插件自动补齐 Python、Node.js、JDK、Appium、驱动和 Python 依赖。同版本的 SMA wheel 也会按安装来源记录的 SHA-256 校验。Appium Doctor 的完整 SDK 诊断保留在插件状态里，不参与就绪判断。设置页只提示实际的安装、校验或手机组件错误。

SMA 已启用并获准运行时，LOOP 启动后先检查本机环境。环境就绪、添加手机或手机重新上线后，桌面端对已添加且 ADB 已授权的空闲手机检查 UiAutomator2 服务包、测试包和服务注册。缺包时仅从当前驱动的 appium-uiautomator2-server 依赖中安装缺项，然后复查。预检不会启动 Appium 会话、切换应用或执行任务。手机可能要求确认安装。

在「设置 → 设备与云机 → 查看环境」查看各手机的状态。同一次连接只自动检查一次。拒绝安装后，处理手机上的安装权限，再点「重新检查」或重连手机。已停用的组件需要在手机上启用。任务执行时仍保留插件的包检查。会话释放失败与缺包分开处理，不能据此重放任务。

运行 sh scripts/build-sma.sh 生成本机开发插件。传入目标三元组构建发行版。可独立分发整个 sma-mcp/plugin 目录，包含原生程序、隐藏清单、Skills、注册表、wheel 和 script。插件版本在 sma-mcp/Cargo.toml 和 .claude-plugin/plugin.json 中维护。修改脚本时更新注册表与 bundle 指纹，重新构建插件。

MCP 采用 stdio。--catalog 只提供 sma_search、sma_describe。桌面通过自己的 MCP 连接转发这两个只读查询，并用 run_sma 登记确认卡。用户确认后 Loop 获取设备独占权，复核绑定、授权和附件。宿主用 sma_status、sma_setup 管理环境，向 sma_run 传 taskId、device、account、script、params、allow。通过 sma_progress、sma_cancel、sma_result 管理进度和回执。进程断开或 outcome_unknown 时先核对实际结果，禁止自动重放。

定时任务由宿主调度。已选择的浏览、养号和读数日程在 job.mcp_call 保存执行描述，原生流程记录 JSON null，旧日程的 SQL NULL 走兼容适配器，领取任务时核对参数并保存 run.mcp_call。已确认发布还要核对原始内容快照及设备相册。Loop 保留设备接管、模型网关、历史记录和业务授权。

## 历史设计和验收记录

下文记录插件迁移前的实现和真机验收，旧版强制路由及宿主安装流程已由上述插件架构取代。

## 1. 目标与定位

sma_autoui 是一套 Python 手机自动化框架（Appium + UiAutomator2 + 视觉 + LLM 自愈），`script/` 下约 90 个脚本覆盖抖音、小红书、快手、微博、B 站、TikTok、FB、Ins、Threads 等平台的评论、发布、养号、私信、采集，经过长期大量场景验证，确定性强。

Loop 已有三块知识：**经验**（`appnotes.rs`，按 App 积累的操作笔记）、**技能**（`skill.rs`，YAML 固定步骤流程）、**做法**（`playbook.rs`，playnote，给模型看的任务做法）。SMA 是第四块，但性质不同：

- 经验、做法给模型提供参考；YAML 技能本身也能执行固定步骤，`run_skill` 和定时任务都要做 SMA 优先级检查；
- SMA 是**替代模型执行的确定性执行器**，整段任务交给一个 Python 进程。

**优先级规则：只要命中 SMA 流程，必走 SMA**，高于经验、技能、做法中的任意一项。经验、技能、做法只在 SMA 未命中时生效。

## 2. 关键事实（决定方案形状）

1. **脚本接口统一**：每个脚本定义一个继承 `BaseScriptArgs` 的参数 dataclass（`sma_autoui/config/script_args.py`），字段 `metadata` 含 `help` / `required` / `choices` / `flags`。通用参数：`-d deviceName`、`-u appium_url`、`-s systemPort`、`-a adbPort`、`-accountId`、`-j job_id` 等。studio 的 `studio/backend/core/scripting/catalog.py` 已能用 ast 静态解析参数而不 import 脚本。
2. **运行方式**：`python script/<app>/<name>.py <args>`。退出码只代表进程结果；有注册关键结果的任务可在本地生成 JSON（fields / records），不能假设文件名固定。收集 stdout 和 stderr。`TaskRunner` 的清理路径可能按 HOME、切换后台、断开会话，结束后的屏幕不一定是业务结果页。
3. **依赖 Appium + UiAutomator2**：需要本机 Appium Server、uiautomator2 driver、每台设备一个 `systemPort`。
4. **与 Loop 抢 UiAutomation**：Loop 自己读界面也用 uiautomator（`loop-device` 的 dump / reader）。同一部手机两边同时用会冲突，**SMA 运行期间 Loop 必须让出这部手机**（类似用户接管）。
5. **运行模式**：框架默认 `RUNTIME_MODE=platform`，会连 MySQL / Redis / 平台接口。Loop 调用必须注入 `RUNTIME_MODE=local`（studio 桌面端同样如此）。
6. **Python ≥ 3.12**：`setup.cfg` 中 `python_requires = >=3.12`。macOS 自带 `/usr/bin/python3` 是 3.9，不能用。
7. **意图描述不全**：只有 `skills/phone/xhs`、`skills/threads` 等少数平台有 `intent/prompt/constraints` 描述，脚本本身只有参数表，命中不能只靠脚本自身信息。
8. **框架内置的 LLM 配置**（`sma_autoui/config/core.py`）是写死的，集成时需通过 `SMA_CONFIG_OVERRIDE` 改为走 Loop 的模型网关。

## 3. 整体架构

```
对话(agent/)                        宿主(src-tauri / loop-core)                    Python
───────────                        ──────────────────────────                    ──────
prepare_task ──► SMA 路由表命中？──是──► 返回 sma{id,needs,gates}，禁止 phone_task
phone_task   ──► SMA 路由表命中？──是──► bail：用 run_sma
run_sma      ──────────────────────────► sma::runner ── reserve 手机 ──► python script/x.py
定时任务 skill_id=sma.<id> ─────────────► orchestrator.trigger ─┘          (RUNTIME_MODE=local)
                                         sma_setup（环境检测/安装） ──► venv + Appium + driver
```

## 4. 桌面启动时自动准备 SMA 环境

### 4.1 使用方法

Loop 桌面包内置 wheel 和已登记的业务脚本。启动或重新检查时，宿主自动校验资源、恢复缺失或损坏的脚本、检测运行环境并在后台补齐缺项。首次安装需要联网。「设置 → 环境与云机」可查看进度、取消或重试。手机任务仍按各自授权规则执行。

运行时下载使用官方 SHA-256 校验，UTC+8 优先尝试镜像，下载或校验失败自动切换来源。

更新资源时用 `scripts/build-sma-wheel.py` 处理第 12 节的上游 wheel，去掉内置凭据与重复构建目录，重建 RECORD，再更新 `environment.rs` 的 SHA。用 `scripts/build-sma-bundle.py` 生成 `sma-mcp/plugin/script`，核对 `catalog.rs` 的脚本指纹。

### 4.2 检查与安装边界

默认目录 `~/.loop/sma/`（实际为 Loop 设置文件同级的 `sma/`）。

| 组件 | 检测与修复 |
|---|---|
| Python 3.x ≥ 3.12 | 检查选定文件、PATH、Homebrew、pyenv 等常用位置，执行版本探测。缺失时下载独立 Python 3.12。 |
| SMA | 独立 `venv/`，禁止 `--user` 和系统 pip；仅安装二进制依赖。检查模块导入、发行包版本和 `pip check`。 |
| Node.js / npm | 检测 Node.js ≥18、npm ≥8，补查 nvm、Windows 常见目录。缺失时下载带 npm 的 Node.js 24，已有兼容 Appium 和驱动时无需重装。 |
| Appium | 优先复用兼容 CLI；需要安装时以 `npm_config_prefix` 限定在 `npm/`，使用 P0 的 Appium 2.11.5，不覆盖系统 CLI。 |
| UiAutomator2 | `driver list --installed --json` 检查 Loop 专用和已有驱动环境。缺失时在独立 `APPIUM_HOME`（`appium/`）安装 4.2.9。 |
| adb、Java 和 SDK | 复用 Loop 的 adb 解析；检测 Java，macOS 通过 `java_home` 查找 JDK，缺失时下载 Temurin 17。以匹配的环境运行 `driver doctor uiautomator2`，诊断结果单独展示。 |

### 4.3 宿主与界面

- [宿主](../src-tauri/src/sma_setup/mod.rs)：桌面专用 `loop_sma_env_state / check / install / cancel / use`，手机远程命令表不开放。每次只运行一个任务。通过 `loop://sma-env` 推送带序号的状态，防止旧快照覆盖新进度。没有自动弹窗，因而不需要单独的 dismiss 状态。
- [安装器](../sma-mcp/src/sma_setup/environment.rs)：系统选择器返回本地文件，`paths.json` 仅保存已验证的解释器路径。检测和安装由[子进程管理](../sma-mcp/src/sma_setup/process.rs)统一限时、取消；不透传包含本机私有源凭据的原始日志。
- [界面](../src/loop/ui/SmaEnv.tsx)：`SmaEnvCard`、`SmaEnvSheet`、`useSmaEnv`。开发预览 `/?mock&first&sma=missing`、`/?mock&sma=fail`、`/?mock&sma=ready`，分别覆盖缺项、安装失败和 Doctor 告警。

### 4.4 验证范围

macOS arm64 使用指定 wheel 在一次性目录中做真实安装，覆盖复用已有 Appium、安装私有 Appium、安装驱动、复查及跳过已完成项。隔离测试不需要手机，不改变用户设备任务。可在已配置基础依赖的开发机上运行（显式选用，会下载依赖）：

```bash
SMA_TEST_FRESH_APPIUM=1 cargo test -p echo-hand --lib sma_setup::tests::isolated_install_and_recheck -- --ignored --nocapture
```

未在全新系统或 Windows、Linux 上验收。浏览器预览使用模拟状态，不替代原生文件选择器的桌面验收。

### 4.5 使用 SMA 时（P1b）

宿主自动导入校验通过的内置脚本到 ~/.loop/sma/script/，执行前再次校验。

### 4.6 Appium 进程（P1b）

复用 P1a 选定的 CLI、驱动目录、Node、Java 与 SDK，**不复用用户运行中的 Appium 服务**。每次任务启动独立的本地子进程、动态端口和随机 base path；只监听 `127.0.0.1`，就绪后再启动 Python。这样取消时不用清空共享服务的会话。当前使用本机 adb 服务端口 5037，设备已有完整 UiAutomator2 服务包时优先复用。

### 4.7 SMA 内置 AI 与 Loop 模型设置

SMA 随包脚本中的 AI 入口分为以下几类：

| 能力 | SMA 入口 | 使用范围 | Loop 配置来源 |
|---|---|---|---|
| 文本 Agent | `KeywordAgent`、`PersonaAgent`、`CommentAgent`、`GeoAgent`、`ContentAgent` | 小红书 / X / Threads / Reddit / Facebook 养号，TikTok 评论线索，豆包 GEO，小红书舆情 | 「设置 → 用哪个模型 → SMA 文本与分析」 |
| 视觉 Agent | `ScreenAgent`、`CoordAgent`、`HealingAgent`、`MediaAgent`、`ScreenVerifier` | 语义定位、截图定位、异常自愈、截图内容解析和图文舆情 | 「设置 → 用哪个模型 → SMA 视觉识别」，并受手机截图共享开关控制 |
| 本地 OCR | `TextRecognizer` / RapidOCR | 指标采集、账号健康检查、视觉定位的文字落点复核 | 本地运行，不调用远程模型 |
| 生图 Agent | `ImageGenAgent` | 小红书和 Facebook 的评论配图 | 当前桌面执行器关闭，脚本自动退回纯文字 |

Loop 启动 SMA 时，通过本机网关把「SMA 文本与分析」「SMA 视觉识别」和「SMA 图片生成」中的模型分别传给对应 Agent。视觉请求仍受手机截图共享开关控制。SMA 配置文件保留真实的 Loop 模型名，便于日志和可用性判断。SMA 不读取独立的远程密钥，也不使用脚本内置的默认密钥。生图需要兼容 OpenAI Images 接口的独立配置，未配置时脚本会自动退回纯文字。

## 5. 手动执行（P1b 已实现）

| 入口 | 范围 | 在对话中尝试 |
|---|---|---|
| `xhs/base/xhs_ces_nurturing` | `run_seconds` 为 10–1800 的整数。限时浏览推荐流，不接受关键词、互动概率或采集参数 | 「用 SMA 在 @我的小红书账号 上纯浏览 60 秒」 |
| `xhs/base/xhs_keyword_nurturing` | 已登记的关键词养号入口，共用 `xhs/base/xhs_ces_nurturing.py`。除 `search_keywords`、`run_seconds` 外，还保留脚本登记的互动概率、评分、热门内容、AI Agent 和关注页参数 | 「用 SMA 搜索 AI 工具并按脚本参数养号」 |
| `douyin/douyin_nurturing` | 推荐页纯浏览，只传 10–1800 秒的 run_seconds | 「抖音刷十分钟，不互动」 |
| `douyin/douyin_keyword_nurturing` | 复用限时浏览脚本，必填 run_seconds 和逐行 search_keywords，search_action_prob 默认 50，关闭所有互动 | 「搜潮玩养号十分钟」 |
| `douyin/douyin_like_nurturing` | 同一脚本，需点赞授权，关键词可选，like_action_prob 默认 10。collect_action_prob 实为关注，强制关闭。回执记录提交搜索、浏览轮数和双击次数 | 「抖音养号十分钟，允许随机点赞」 |
| `douyin/douyin_comment` | `target_url_list` 只接受一个规范视频链接或短链接，`comment_list` 为一条不超过 200 字的原文。固定先点赞后评论 | 指定绑定的抖音账号、作品链接、点赞授权和评论原文；核对后再确认 |

- [对话工具](../agent/skills/loop-tools.ts)：P2 命中时不必说出 SMA 或脚本名。禁止从自动唤醒和不可信内容发起，抖音仍检查用户是否明确允许点赞和评论。
- [宿主](../src-tauri/src/sma/mod.rs)：核验账号、平台、手机、用户公约和脚本状态，创建 `mode=sma` 的待确认卡而非直接操作。用户核对实际登录账号、动作与参数后确认一次；确认不等于已经完成。运行前再次核对绑定和公约。登录检查不能替代对手机当前账号的人工核实。
- [设备独占](../crates/loop-device/src/reader.rs)：沿用 `reserve` / `make_room` 调度，在同一宿主进程内按 serial 等在途读屏结束、关闭 reader、拒绝新请求，覆盖常驻读屏、普通 dump 兜底和发布预检。其他进程或外部工具不在此锁的范围内。
- [执行器](../src-tauri/src/sma/runner.rs) 与 [Python 桥](../sma-mcp/src/bridge.py)：用独立 venv 的 `python -I`，通过 stdin 传递受信脚本内容与结构化参数，调用原业务类的 `run_flow`。不用 CLI 默认的整任务重试、实时大屏和 HOME 清后台。强制 local，关闭通知、清空框架模型配置中的 key，限制常见 Python socket 外联；不是操作系统级沙箱。临时产物目录按任务隔离，结束删除。日志保留阶段，不转发原始 stdout/stderr。
- **停止和恢复**：用户点停止、接管、超时或宿主停止时触发取消。清理仅针对本次私有实例中经校验的会话，确认清空后归还 reader。无法确认时暂停该 serial 的读屏，等待设备端服务退出。卡片不提供「接着做」，重启不重放，结束不触发新一轮模型自行补救。
- **结果**：不以退出码判定业务完成。抖音核对唯一记录的链接和原文，只确认脚本记录了发送操作，不宣称平台已展示。小红书要求 `rounds` 和 `swipes` 均为正整数；轮次是脚本外层计数，上滑次数只在 `smart_swipe` 成功返回后增加。无证据、登录/验证异常等以失败和说明收尾，先人工核实，不自动换执行器。

### 5.1 验证边界

- 对话工具用模拟模型检验参数、平台和授权。Rust 测试覆盖确认只消费一次、重启失效、绑定与公约复查、结果不匹配、会话归属以及设备读屏互斥。导入测试使用两份真实脚本并在临时副本上验证篡改被拒。
- `sma_avd_handoff` 仅允许指定的 `LoopP1b` 测试 AVD。真实 Rust runner、Python wheel、脚本类、Appium 和 reader 运行三轮（完成 → 连接后取消 → 再完成），只在测试中替换业务动作和目标为系统设置页；回归用例要求实际调用一次 `smart_swipe`，而不只返回合成轮数。浏览器开发预览 `/?mock&sma=task` 可在对话页检查确认卡。
- 未在真实平台发评论，也未把测试环境写入用户的正式安装目录。原生窗口交互、设备实时登录身份、Windows/Linux 和宿主异常崩溃后的外部进程回收仍需单独验收。

### 5.2 小红书纯浏览真机验收（2026-12-18）

指定的 Android 15 网络 ADB 设备，已安装小红书（versionCode 9490803）和 UiAutomator2 Server。使用临时独立环境、SMA 1.5.0 wheel、原始 `xhs/base/xhs_ces_nurturing.py` 和真实 Rust Runner。只读检查 Loop 绑定及调度，确认唯一正常的小红书账号、设备空闲、应用在前台且没有人工处理提示。真实业务只跑一次，未替换 `run_flow`、未注入直接成功的返回值。

- **先修复再实测**：离线复现 `Driver.smart_swipe` 访问空报告导致的 `AttributeError`。桥接层将脚本创建的 `flow.report` 挂到 `driver.report`，关闭该浏览路径的定位自愈，并在每次上滑前检查方向与前台包。上游 wheel 和脚本未修改。
- **实测**：`run_seconds=60`，无关键词、不进入关注页，点赞、收藏、关注、搜索概率为 0。结构化结果为 **3 轮、11 次成功上滑**。这不是阅读笔记篇数。Runner 在 6.97 秒报告连接，86.68 秒返回结果；60 秒为业务配置，不是端到端时限，包含启动、登录检查、脚本等待和收尾的总耗时不能直接视作浏览时长。
- **释放验证**：启动、执行和回收三个阶段同 serial 的并发读屏均被拒绝。归还后首次读屏 626 ms，前后界面树不同，仍在小红书且有「我」标签。环境基线一致；复查无目标机 ADB 转发、测试 reader 或 UiAutomator2 服务进程。未保存界面树或笔记内容。
- **边界**：验收入口为默认忽略的 `sma_real_browse_once`，未经过桌面聊天卡片或应用内调度器。需要显式指定设备、账号、解释器、脚本目录及一次性授权；默认只做前置检查。本次没有执行搜索、点赞、收藏、关注、评论或发布流程。

## 6. P2：命中即走 SMA

[内置路由表](../sma-mcp/plugin/sma_script_specs.json)随宿主编译，只有已审核的脚本 ID 能进入执行器。由 [Rust 匹配器](../crates/loop-core/src/sma.rs)判断平台、动作、必要特征和排除条件。**运行环境是否就绪、能否立即抽齐参数，不影响能力是否命中。** 新增脚本需同步审核指纹、参数、动作和结果校验；仅把 `.py` 放进目录不会自动获得执行权。

| 用户指令或任务 | 行为 |
|---|---|
| 「在小红书浏览一分钟，不点赞、不关注」 | 命中纯浏览。目标唯一、时长明确且无附件、显式技能和前置 hook 时，直接创建待确认卡，不调用模型操控手机。 |
| 「小红书纯浏览」→「60 秒」 | 先问时长；只有纯时长回复可补全上条缺时长的请求。多账号需明确账号或手机，不随机挑。 |
| 「给这条抖音视频点赞并评论『好看』」 | 命中评论流程，仍需一个合法作品链接、原文、两项授权和确认卡。没有授权不得自动点赞。 |
| 「看看抖音视频评论」「小红书搜美食养号」「只打开小红书」 | 前两项先匹配 SMA 的对应脚本和参数，最后一项沿用手机执行链。 |
| 环境未装或脚本未导入 | 自动准备环境，桌面对话可直接打开 SMA 环境面板；不调用旧流程凑数。 |

## 7. P2：执行入口和定时任务

- [对话宿主](../src-tauri/src/sma/routes.rs)在模型选工具前读取用户原话。`prepare_task` 命中时返回 `sma`（脚本、目标包名、缺参清单、动作、就绪状态）及空 `playbooks`。命中后移除旧执行工具，并在宿主侧复核 `phone_task`、`run_skill`、`publish_post` 及旧卡片入口。命中不意味着自动确认。
- [调度器](../crates/loop-core/src/orchestrator/sma.rs)在 YAML 加载与修复之前分流。原 `xhs.warmup` 的空话题且点赞和关注均关闭时走 SMA，旧任务无时长按脚本默认 600 秒。非空话题、互动、额外参数和已有 YAML 断点保留原执行方式。新建的纯浏览日程使用 `sma.xhs/base/xhs_ces_nurturing`，若已有同账号旧纯浏览日程则复用，传空节奏不重置自定义时间。其他平台与提交型脚本不能以 `sma.*` 定时运行。
- 桌面「交代一件事 → 重复的事 → 养号」不填话题时显示纯浏览时长（10–1800 秒）；填写话题后使用原关键词流程。定时任务遵守夜间休息、设备占用、接管和优先级，只复用已装的手机辅助包，不在无人值守时安装。未配置时本次失败，不自动切回 YAML；后续日程仍按其原有节奏到期。
- [数据库迁移 0023](../crates/loop-storage/src/migrations/0023_sma_route.sql)新增 `run.sma_script`，在队列领取时写入实际脚本，保留原任务 ID 和统计。运行失败不进入 YAML 修复或自动重试；宿主重启将上次中断的 SMA 运行记为失败，避免重放。对话卡片仍使用既有 `mode=sma` 和 `errand` 生命周期。
- 验证覆盖：内存数据库模拟定时到期、手动触发、配置缺失、失败、重启、保留日程和非命中路径；模拟 Agent 误选执行器、缺授权和跨平台；浏览器 `/?mock&sma=setup` 验证缺环境入口。上述回归未启动实际日程或操作真实手机；另行授权的真机验收见下节。规则只覆盖表中列出的场景，不保证任意自然语言改写都能识别。

### 7.1 自然指令 → 确认卡 → 真机（2026-12-18）

- 原句：**帮我在小红书浏览一分钟，不点赞、不关注。** 未提供应用包名、脚本 ID、显式工具调用或 SMA 关键词。通过[桌面宿主聊天接口](../src-tauri/src/loop_cmds.rs)发起，未启动模型进程。宿主返回「已匹配小红书限时浏览，请核对账号和时长后确认执行。」只生成一张 `mode=sma`、`status=asking` 的卡片；未确认前无 run。真实请求为 `xhs/base/xhs_ces_nurturing`，`run_seconds=60`，`allow=[]`。
- 在独立临时运行环境和内存数据库中，仅为指定 Android 15 测试机建立一个验收账号映射。先检查正式 Loop 无冲突任务，再通过 [errand_answer_impl](../src-tauri/src/phone_task_cmds.rs) 确认一次，未替换业务类或模拟运行结果。执行期间调度预留生效、同设备读屏被拒，手机前台为小红书。
- **通过**：确认后 27.42 秒收到已连接事件，100.04 秒返回 `done`，**2 轮、10 次成功上滑**，不是 10 篇笔记。60 秒是业务配置而非端到端上限。3 条运行轨迹均为 `sma.*`，模型调用 0 次。归还后 511 ms 重新读到变化的界面树，仍为小红书，未保留界面树内容。
- 复核：目标机设置、辅助组件和转发与基线一致，无残留测试进程；其他设备的 ADB 列表收尾时与基线不同，随后复查恢复一致，原因未判定。未向其他手机发操作指令。Doctor 仍报告缺少 `apkanalyzer` 和可选的 `bundletool.jar`，本次实际会话正常。
- [验收用例](../src-tauri/src/sma_setup/tests.rs) 默认忽略，要求独立临时设置目录及明确授权，未授权时仅生成并检查待确认卡。验证覆盖真实宿主处理函数、设备调度、SMA 脚本及任务结果回写，不包括 Tauri 窗口点击、线上账号身份核验、正式数据库写入或定时触发。

### 7.2 旧日程自然到期 → SMA 纯浏览真机验收（2026-12-18）

在独立的临时 SQLite 库中仅建立一个测试账号和一条 `xhs.warmup` 日程，使用 `at 21:29`、`topics=[]`、`like=false`、`follow=false`、`run_seconds=60`。使用真实 `Orchestrator::serve` 和本机时钟，不调用 `trigger`，不手改 `next_at`。未运行模型。本次针对指定 Android 15 手机，不是模拟器。

- **触发**：到期前核实无 run。计划 21:29:00.000，数据库 `started_at` 为 21:29:00.130（UTC+8），本次启动偏差 130 ms。`manual=0`，`attempt=1`，原任务 ID `xhs.warmup`，`sma_script=xhs/base/xhs_ces_nurturing`。仅一次 queued、一次 start，没有重试。
- **完成**：21:30:42.750，执行耗时 102.620 秒（含环境扫描、建连及清理）。`status=done`，`sma.execute=ok`，1 轮、9 次成功上滑，模型调用 0 次。验证了同设备读屏互斥，成功统计 1/1；下一次自动推进到 12 月 19 日 21:29:00，随后删除临时日程，不会再次触发。
- **收尾问题**：首次整体验收在业务完成、日程推进及结果核验之后，因 `dump: no active window` 失败。连接已建立，同一 reader 连接稍后再次读取可恢复。修复为仅对此错误在原连接等待 400 ms 后再读一次，仍受总超时限制，不重试业务。用原 `done` 记录单独复查，读屏并释放耗时 611 ms；该数字不是首次归还延迟。未再次运行手机任务，修复后的整轮验收没有重新执行。
- **范围**：避开正式日程，确认首页和发现页选中后才允许执行。正式数据库只读，未改动原任务；未向其他手机发送操作指令。此用例不覆盖当前停留在消息页时自动导航到首页的能力。测试代码见[定时验收](../src-tauri/src/sma/scheduled.rs)和[读屏重试](../crates/loop-device/src/reader.rs)，真机用例默认忽略。

## 8. 安全边界

- SMA 脚本绕过 Loop gateway（commit 按钮拦截、human_only 检测），只能靠**入口审批**：路由表 `gates` 中的动作，用户原话未明确允许就先问。
- 验证码、风控、登录失效：P1b 识别到异常后停止并提示人工处理，不自行重试；后续再评估 `need_you` 的安全续跑。
- `SMA_CONFIG_OVERRIDE` 的优先级高于环境变量。仅使用宿主生成的覆盖文件，显式锁定 `local`，核验生效值；另关通知、实时大屏及未授权的模型调用。平台开关关闭不等于进程无外联。

## 9. 平台范围

- 仅桌面宿主（macOS / Windows / Linux）执行 SMA；
- mobile 端无法运行 Python，只能远程触发桌面宿主执行。

## 10. 分阶段

| 阶段 | 内容 | 完成标志 |
|---|---|---|
| **P0 验证**（1–2 天） | ① 在 Loop 管理的手机上手动跑 `douyin_comment.py`，确认 Loop 暂停读界面后 Appium 会话正常；② `RUNTIME_MODE=local` 不连库、不上传；③ 拿到 `关键结果.json`；④ 在一台全新 mac 上走通 Python 3.12 → venv → wheel → Appium → driver → `driver doctor`，确认是否需要 JAVA_HOME、全程耗时 | 共存可行、环境链路清单定稿 |
| **P1a 环境引导** | `sma_setup/` + `SmaEnv.tsx` + 设置页卡片 + 首次运行页入口 | 全新机器能按引导装好环境 |
| **P1b 执行** | `sma/runner.rs`、`catalog.rs`、`run_sma` 工具，先接 2–3 个脚本（抖音评论、小红书养号） | 对话中手动 `run_sma` 跑通，有结果回报 |
| **P2 命中与优先级** | `sma_script_specs.json`、`prepare_task` 命中、`phone_task` 硬拦截、定时任务 `sma.*` | 命中即走 SMA，有测试覆盖 |
| **P3 运营** | bundle 更新通道（随 Loop 发版或单独下载）、LLM 自愈走 Loop 网关、更多脚本路由 | — |

### P3 进展：更多脚本路由

**已接入 `douyin/douyin_nurturing`（抖音限时纯浏览）。** 状态：单元测试通过，真机验收通过（见下）。

**已接入 `ks/ks_nurturing`（快手极速版限时纯浏览）。** 状态：代码与单元测试通过，真机业务验收通过（见下）。

**已接入 `bilibili/bili_nurturing`（B 站限时纯浏览）。** 状态：代码与单元测试通过，**尚未真机验收**。

**已接入 `weibo/weibo_nurturing`（微博限时纯浏览）。** 状态：代码与单元测试通过，**尚未真机验收**。

- 路由：`sma_script_specs.json` 中的抖音浏览规则；`goal()` 改为同平台多条路由各自按关键词、排除词、必需词筛选，恰好一条命中才算（评论与浏览共用「抖音」别名，不再被当成歧义）。
- 固定为纯浏览：搜索/点赞/关注（脚本里的 `collect_action_prob` 实际驱动关注）概率全部归零；桥接层禁用 `tap_by_adb`、定位自愈和非上滑，前台必须是抖音。该脚本的 `driver.report` 为空，桥接层挂了空实现，否则首次滑动即崩溃。
- 结果校验与小红书同口径：`rounds>0` 且成功上滑 `>0`。
- 范围限制：仅一次性对话执行；**不接入定时任务**（现有 `xhs.warmup` 日程只对应小红书，抖音浏览不借用）。
- 首页检查（小红书）：开始滑动前确认底部「首页」选中，否则只点一次「首页」，仍不在则中止。依赖界面树 `selected` 属性，未真机确认。
- 快手接入：使用 Loop 平台 ID `kuaishou` 绑定账号，宿主启动包名 `com.kuaishou.nebula`；关闭搜索、点赞、关注，检查快手底部「首页」节点选中后才滑动；不接入定时任务。
- 微博接入：使用 Loop 平台 ID `weibo`，应用包 `com.sina.weibo`；关闭搜索、点赞、关注，屏蔽微博脚本默认的内容卡点击，只保留首页推荐流上滑；不接入定时任务。
- 微博脚本 SHA-256：`dad2454eef8afc9ac07e9c050f55b954dce9b05c443e20baa31dda845f456ece`。
- B 站接入：使用 Loop 平台 ID `bilibili`，应用包 `tv.danmaku.bili`；关闭搜索、点赞、关注，并屏蔽脚本默认的内容卡点击/进入视频，只保留推荐流上滑。检查 B 站底部「首页」或「主页」节点为 `selected=true` 后才执行；不接入定时任务。
- B 站脚本的默认流程会点进视频卡片，即使互动概率为 0 也可能产生点击。因此 Loop 的纯浏览契约显式将 `_watch_random_video` 替换为空操作，避免“纯浏览”越界成进入内容详情。
- B 站脚本 SHA-256：`bd4ec5b3a8e4637ebf587f55d661d2b1efae98eb1b5a2c7545d6f137fbeff6b5`。
- **B 站真机验收（`172.25.59.4:5555`）未通过前置条件**：预检初版把底部「我的」标签误当作已登录，实际执行后 B 站登录检查发现顶部存在「登录」引导，约 37.95 秒退出，错误为「SMA 遇到登录或安全验证」。没有产生上滑、点击或互动；归还后读屏 963 ms，Appium 会话已回收。
- 已修正真机验收预检：同时排除 B 站界面中任何 `text/content-desc` 包含「登录」的节点。修复后宿主 SMA 相关 24 个测试通过。测试机仍保留 B 站安装，等待登录后再验收。

- **快手真机验收（`172.25.59.4:5555`，60 秒，不互动）**：预检通过（应用已安装、登录标记存在、首页选中、无人工处理页面）。实际运行 124.29 秒，4 轮、4 次上滑，结果记录为 `SMA 已完成快手限时浏览`；Appium 会话回收后首次读屏 540 ms。
- 首次验收命令最后被收尾断言误报为失败：快手纯浏览脚本完成后正常停在视频 WebView 页，旧断言要求收尾仍位于「首页」并因此失败。业务结果已经确认，不重复执行真实浏览；已将验收收尾改为只确认前台仍是快手且没有人工处理页面。修复后 `sma` 相关 21 个宿主测试通过。
- 验收后测试机仍在线，快手包保留；发现一个已有的 `scrcpy` adb 转发（`tcp:52463 -> localabstract:scrcpy_423e2bb3`），不是本次 SMA 创建，未擅自删除。
- 回归（本次）：loop-core 376、宿主 105（15 忽略为真机测试）、agent 288 全部通过；tsc 无错误。

**抖音浏览真机验收（`172.25.59.4:5555`，60 秒，不互动）：**

- 第一次执行失败，连接后约 37 秒中断：桥接层的 `browse_swipe(direction, **kwargs)` 只收关键字参数，而抖音脚本以位置参数调用 `smart_swipe("UP", "MIDDLE")`，抛出 `TypeError`；小红书脚本全用关键字，所以此前没暴露。宿主把 Python stderr 丢弃，只报「结果未确认」，没有误判成功。已改为透传 `*args`。
- 修复后：5 轮、5 次上滑，98.5 秒，状态 done；读屏归还 725 ms；手机应用包列表前后一致；无残留 Appium、端口转发。
- 验收中发现：手机上的抖音停在「拍摄」页，按返回键两次均无效（第二次提示「再按一次退出拍摄页」后仍未退出），用 `force-stop` 后重启回到推荐流才开始。这与小红书起始页问题同类。抖音浏览目前没有「在推荐流」检查，只检查「我」标签；建议下一步补。
- **抖音推荐流检查（已补）**：开始滑动前读界面树，顶部「推荐」标签的无障碍描述必须是「已选中，推荐，按钮」（真机采集；抖音不用 `selected` 属性），否则中止，不点击、不返回。选择中止而非自动导航：拍摄页按返回键退不出去。
  - 验证：判断函数用真机节点写法做了正反用例（推荐选中/未选中/关注选中/别的应用）；真机带检查再跑一次通过（5 轮 5 次上滑，127.7 秒，读屏 999 ms 归还）。
  - 局限：真机上没能造出反例。框架连接时默认 `forceAppLaunch=True` 会冷启动抖音，不论手机原来停在哪页，脚本看到的都是重启后的页面，所以该检查是冷启动后落在直播/消息/恢复页的兜底。小红书脚本同样走这条冷启动路径，其首页检查的定位也同理。
- 测试辅助：`SMA_TEST_STDERR` 仅在测试构建下把 Python stderr 写到文件，正式运行仍丢弃。

后续候选（均需先审阅脚本、确定参数契约和结果判据再接入）：其余发布/私信/采集类涉及真实发布，需逐个设授权门槛。

### P3 进展：脚本 bundle 分发基础

- 新增 `scripts/build-sma-bundle.py`：从外部 `sma_autoui/script` 只复制已审阅的 5 个脚本，生成 `sma_bundle.json`（schema、bundle_version、逐脚本 SHA-256）。
- Loop 导入 script 目录时识别该清单；先完整校验所有脚本，再写入 staging 目录，最后原子替换 `~/.loop/sma/script`。替换失败会恢复旧目录，当前可用脚本不被半包破坏。
- 现有编译期批准哈希仍是最终安全边界：bundle 清单不能授权新脚本，未进入 Loop `catalog.rs` 的脚本会被拒绝。旧的无清单目录继续兼容，状态显示为 legacy。
- UI 显示已导入 bundle 版本；当前没有接入未知官方 URL 或自动联网下载，避免在没有可信发布地址/签名协议时引入供应链风险。后续发布系统只需把可信 bundle 下载到本地，再复用同一导入校验入口。

### P3 进展：SMA 自愈模型出口安全边界

- 当前 Loop 执行 SMA 时显式清空 wheel 的 `LLM_TEXT_*`、`LLM_VISION_*`、`LLM_TYPESAFE_*`、生图配置和模型名，并关闭 `LLM_THINKING`；SMA 的本地规则自愈仍可用，但 AI 自愈不会读取 wheel 默认配置、不会直连外部模型。
- Loop 现有模型网关已经集中在桌面 Agent sidecar，下一步应新增一个仅绑定本次 SMA 任务的 triage/vision 宿主桥接，再把结果以受控结构返回；不能通过给 Python 注入 API Key 或公网 URL 来“统一”。
- 本轮先完成安全止血，避免 `sma_autoui` wheel 默认配置绕过 Loop 计费、路由和审计；AI 自愈桥接尚未宣称完成。

### P3 进展：Loop → SMA 受控自愈网关

- 手动 SMA 与定时 SMA 现在都把 Loop `AgentSlot` 传入同一个本机 triage 网关；每次任务随机绑定 `127.0.0.1` 端口和一次性 bearer token，任务结束即关闭。
- Python 仍不获得任何外部 API Key。它只得到本机 OpenAI-compatible `chat/completions` 地址；网关把请求转成 Loop `Agent::triage`，因此模型路由、账单和 sidecar 由 Loop 统一管理。
- 网关只把 triage 结果映射为 `WAIT` 或 `ABORT`。不把 AI 的 `tap/back/坐标` 暴露给 SMA，避免成熟脚本的自愈越界为任意点击。
- 未提供 Agent 时仍可执行本地规则 SMA，但 AI 自愈保持关闭；SMA 的默认配置清空措施继续保留。
- 网关首版为最小安全协议：请求走 OpenAI-compatible `chat/completions`，响应只映射为 SMA HealingOutput 的 `WAIT` 或 `ABORT`；AI 不能通过该通道生成点击、返回键或坐标。
- 回归：宿主 SMA 25 通过、agent 288 通过、TypeScript 检查通过；未执行真机动作。

### P3 进展：六脚本统一 ScriptSpec

- 统一浏览执行规格已落地到 bridge 的 `browse_spec()` / `browse_flow()` / `ensure_browse_entry()`：平台包名、脚本类、参数归零策略、是否禁 tap、是否禁内容卡点击、首页检查器由规格声明决定。
- 现有 5 个浏览脚本（小红书、抖音、快手、B 站、微博）共用同一套 Python 执行生命周期；抖音评论仍保留独立的评论契约，因为它是提交动作，不属于浏览 ScriptSpec。
- `Script`/路由/白名单/bundle/结果校验/UI 映射已覆盖 6 个脚本；新增 `all_browse_scripts_have_a_script_spec` 测试防止以后增加脚本却漏掉规格。
- 桌面端环境面板通过 `loop_sma_specs` 动态显示已导入脚本标题，技能标题也优先读取宿主规格。Agent 的 `run_sma` 参数枚举、目标 App 校验、脚本类型和步骤文案从同一份 `SMA_SPECS` 派生，新增脚本不会再要求分别维护这些映射。
- `sma_script_specs.json` 是 Rust、Agent 和浏览器 mock 共用的唯一 ScriptSpec 元数据源；`phrases` 保存原有的自然语言匹配规则。发布按应用包名和素材类型选择。打包命令会检查未登记的 `run_flow` 和内容指纹，`source` 引用已有脚本的执行配置只复制一次。
- 本次只抽取执行逻辑，没有改变现有脚本业务函数或真机行为；微博仍未真机验收。

## 11. 待定

- 无 JDK 的机器能否运行本次以外的场景仍待验证；未设置 `JAVA_HOME` 不等于没有 JDK。
- 路由表由谁维护：随 sma_autoui 仓库发布（推荐，脚本作者最清楚 intent），还是放在 Loop 仓库。

## 12. P0 验证记录（2026-12-18）

**结论：模拟器与指定测试机均能顺序交接；异常退出后必须显式回收本次 Appium 会话。** 模拟器首轮使用 macOS arm64、Node 24.12.0、npm 11.12.0、OpenJDK 17.0.12、adb 1.0.41。开始时 adb 在线设备为 0；测试使用新建的 Android 12 / API 31 arm64 临时 AVD，不复用个人模拟器和业务账号。

### 实测证据

- **包**：指定 `sma_autoui-1.5.0-py3-none-any.whl` 通过 ZIP CRC 校验，元数据要求 Python ≥3.12。SHA-256 `4c2c1c1df744529afff8ded7ebce075f023fa50e9b904dd1d800a1c281186984`。包内配置入口、结果报告、TaskRunner 三份源码与本地仓库逐字节相同；不含 `script/` 业务脚本，需单独分发。
- **安装**：在本机新建 Python 3.12.12 venv，用 pip 25.3 仅允许二进制包，创建环境与安装共 1,045 秒（17 分 25 秒，含下载），安装后约 560 MiB。`pip check` 通过，wheel 中 192 个 `.py` 文件与安装目录逐字节一致。`douyin_comment.py --help` 成功并包含 `--comment_list`；没有运行实际业务。另一个独立 venv 使用 uv 联网安装耗时 633.57 秒，86 个包的依赖检查、合成报告和 `--help` 均通过；本机原有 uv 离线缓存不足以安装。网络、缓存和计时范围不同，不能据此比较工具性能。以上均不是全新 Mac 上从零安装 JDK、SDK、Appium 的耗时。
- **Loop**：调度预留测试 1/1、reader 测试 9/9 通过。临时 Rust 测试程序直接依赖本仓库 `loop-device`，在同一个进程中按 `reader::dump → reader::stop → 建 Appium 会话 → 读界面树 → 删除会话 → 确认会话数为 0 → reader::dump` 连做两轮。Appium 阶段分别为 3.93 s、1.93 s；归还后的首次读屏分别为 142 ms、126 ms。没有等待 reader 的 90 秒空闲回收。
- **环境**：已有 Appium 2.11.5，默认驱动列表为空。隔离安装 UiAutomator2 4.2.9 后，Doctor 报 3 项必需修复；给进程设置 `JAVA_HOME` 后剩 `apkanalyzer` 一项，`bundletool.jar` 为可选项，Doctor 仍返回 1。在 `ANDROID_HOME` 仅暴露 platform-tools、清除本次 AVD 的三个 Appium APK 后重新建连也成功（3.46 s，恢复读屏 152 ms）。未设置 `JAVA_HOME` 的热启动也成功，但机器一直装有 JDK。此结论限于本次驱动和只读场景。

- **本地模式**：在隔离子进程中仅设置 `RUNTIME_MODE=local` 时，上传、MySQL、Redis、TDengine、远程重建开关全部为假。用只含 `RUNTIME_MODE=platform` 的 JSON 做反例，五项均变为真；使用显式 local 覆盖后五项重新关闭。反例只读取开关，禁止网络访问。用真实 `KeyResultReport` 写入并读回合成记录 `probe=ok`，实际路径为 `<ARTIFACT_DIR>/<job_id>/reports/任务关键结果_任务.json`。探针无被拦截的 Python socket 事件，不等于所有脚本都离线。
- **反向验证**：Appium 会话仍活跃时故意调用一次 `reader::dump`，得到 `IllegalStateException: UiAutomationService ... already ...`。即使随后删除会话，同一 reader 进程立即重试仍报错。`reader.rs` 的拒绝冷却常量 `REFUSED_FOR` 为 10 分钟（源码值，未实测等待时长）。因此需要在调用 reader 之前挡住并发读屏，不能靠失败后重试。
- **业务失败注入**：抽取抖音脚本原始 `run_flow` 方法，替换全部设备动作和结果收集器为内存对象。两个目标分别注入 2、1、0 次打开失败，三组均正常返回，结果记录数分别为 0、1、2；每次成功打开后均先调用模拟点赞、再调用模拟评论。未在平台执行任何互动。

### 使用实际 SMA wheel 的交接结果

本轮临时探针只连接独立的本地 Appium 和测试 AVD。指定 `adbPort=5037`（`Device` 默认是 5002）、独立 `systemPort` 和任务目录。启动时曾遇到 `dump: no active window`，在模拟器系统设置窗口可读后复测。`sys.boot_completed=1` 不能单独作为界面就绪信号。三种场景均在同一 Rust 进程中执行 `reader::stop`、让 SMA 读取界面树、确认服务端会话归零，再重新读屏。未保留界面树。

| 场景 | 结果 | 归还后 Loop 首次读屏 |
|---|---|---|
| SMA `Driver.connect` → 读树 → 合成报告 → `disconnect` | 通过，8.02 s | 145 ms |
| 读树后对测试 Python 子进程发 SIGTERM | **仍残留 1 个服务端会话**；测试宿主显式删除本次会话后归零，共 4.13 s | 139 ms |
| `TaskRunner.run`，禁用重试与保活，业务函数只读树并添加一行合成结果 | 通过，含框架默认 UI 收尾共 13.83 s | 221 ms |

正常与 TaskRunner 两条路径均从本次任务目录读回 `任务关键结果_P0.json`，字段为 `probe`，唯一记录为 `ok`。Python 审计钩子未观察到非回环的 `socket.connect`、`socket.getaddrinfo` 或 `socket.sendto` 尝试。该检查不覆盖原生库、其他进程或真实业务脚本。

**实现要求**：宿主必须知道自己创建的会话 ID；取消时仅删除对应会话，确认释放后再放行 reader。不可枚举后清空共享服务。无法确认释放时报告设备待恢复，不能回落到其他执行器。

### 指定测试机：正常、中断、再接管（2026-12-18）

目标为 Loop 中指定的网络 ADB 设备（Android 15 / API 35，arm64），另有一台手机在线。使用原仓库 `loop-device` 编译独立 Rust 探针，同一进程调用 `reader::dump` / `reader::stop`。SMA 1.5.0 的 `Driver` 在独立 Python 进程中运行，锁定同一 `udid`，使用独立 Appium 2.11.5、UiAutomator2 驱动 4.2.9。每轮前只读核对 Loop 任务、近期调度和设备是否空闲。未通过桌面端派发任务，也未改动调度数据库。

设备上已有 UiAutomator2 Server 10.6.6，高于驱动自带的 7.7.1。本次通过 `skipServerInstallation` 和 `skipDeviceInitialization` 复用已有服务，跳过解锁、应用启动和 logcat 采集。不运行会操作 HOME / 最近任务的 `TaskRunner` 默认收尾。只校验界面树非空，不留存树内容。此组合通过不意味着所有版本都可跳过安装。

| 顺序 | SMA 阶段（含 Python 启动、会话和清理） | 服务端会话数：清理前 → 后 | Loop 恢复读屏 |
|---|---:|---:|---:|
| 正常读取、合成结果、断开 | 24.02 s | 0 → 0 | 365 ms |
| 读树后终止 Python，按已记录的会话 ID 删除 | 5.53 s | 1 → 0 | 387 ms |
| 取消后重新接管、正常断开 | 5.42 s | 0 → 0 | 384 ms |

- 开始时 Loop 首次读屏 409 ms。正常两轮各回读一份仅含 `probe=ok` 的合成结果；中断轮未生成结果，不能算业务成功。首轮较慢，未分解其耗时，不能据此设定生产超时。
- 各轮结束时另一台手机的 adb 在线状态及全局转发列表与基线一致，没有向另一台设备发送读屏或操作指令。此检查不等于两台设备同时执行业务的压力测试。
- 目标设备的 Appium 包及版本、reader 文件校验值、动画、输入法、息屏超时和三项隐藏 API 策略在各轮结束时均与基线一致。最终没有测试 reader、UiAutomator2 Server 进程、测试端口监听或新增转发。没有执行评论、点赞、发布或其他账号操作。

### 还需区分的边界

[调度预留](../crates/loop-core/src/orchestrator/mod.rs) 不能替代 [reader 释放](../crates/loop-device/src/reader.rs)。[phone_screen](../src-tauri/src/phone_tools.rs) 目前只看用户接管，不会因为预留而拒绝读屏。P0 临时测试程序只证明顺序交接；P1b 已在设备层加入读屏互斥，见第 5 节。

`douyin_comment.py` 会先点赞再评论，失败可跳过，只注册 `source_url`、`comment_text`。实际验收须另行明确测试账号、作品、文案及两项授权；不得把进程退出码或合成 JSON 当成实际评论成功的证据。

### 复测入口

在 Loop 仓库根目录执行[桌面预检](../scripts/sma_p0.py)。它不安装依赖、不创建 Appium 会话、不运行抖音脚本。默认检查当前解释器、wheel、命令可用性、adb 在线数量及驱动，需人工核对 doctor 必需项；退出码不代表 P0 通过。

```bash
python3 -I scripts/sma_p0.py ~/PycharmProjects/sma_autoui/dist/sma_autoui-1.5.0-py3-none-any.whl
```

用安装了指定 wheel 的独立 venv 解释器替换 `python3` 并追加 `--local`，可额外检查平台开关及合成 JSON 写入和回读。探针只拦截本次 Python 进程的部分 socket 事件，不是全链路网络隔离证明。

以下两组是现有模拟测试，不替代上述真机验收：

```bash
cargo test --offline -p loop-core reserved_phone_starts_no_runs_and_make_room_waits_for_the_running_one
```

```bash
cargo test --offline -p loop-device reader::tests
```
