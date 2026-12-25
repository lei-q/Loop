# 进化回流服务与本机双向联调

服务监听 `127.0.0.1`。Node ≥22.18，类型检查复用 `engine` 的开发依赖。以下联调用合成样本，公网上线和真实灰度另行验收。

## 受控试点

1. 服务端用 `node cloud/scripts/serve.ts --config <私有配置文件>` 启动。配置 `dataDir`、`bundleKeyId` 和 `bundlePrivateKeyPem`。私钥仅交付签发服务。设置 `registration: true` 允许新安装登记公钥，或沿用预登记模式。管理成员为 `members` 数组，每项包含唯一名称 `name`、`role` 和独立的 `token`（至少 24 字符）。角色与入口见 [调试台](../doc/LOOP_CONSOLE.md)。
2. 生产接入由受控网关终止 HTTPS，管理路由 `/v1/evolution/admin/` 仅向团队开放。桌面构建时设置 `LOOP_EVOLUTION_ORIGIN`（仅源地址）与 `LOOP_EVOLUTION_PUBLIC_KEYS`（签发 keyId 到公钥 PEM 的 JSON 对象）。调试构建另支持运行时回环 HTTP。新安装按部署地址在本机共用一个匿名身份，各手机与应用分区单独保存知识和队列。
3. 用户在设置中选择手机、应用和授权档位。仅接收模式发送登记、拉取与安装状态回执。汇总模式另外发送统计和使用回执，样本模式再增加结构化材料。首次任务试验先核对最近同步成功和候选登记。使用 `rollout.internal` 指定内部安装 ID 数组。默认每个阶段至少 20 个使用安装、24 小时观察和 95% 独立成功率。设置 `rollout.baselineCostMicros` 后，费用缺测或平均增幅超过 `maxCostIncrease`（默认 0.1）会阻止扩大灰度。
4. 服务首次打开数据目录时把旧 JSON 快照迁移至 `evolution.sqlite`，使用 WAL 和事务。聚合时按 `retentionDays`（默认 30 天）清理过期上报、回执、安装统计与审计。迁移前停服并备份整个目录。回退旧版本时停服、保留新库、恢复旧目录和对应程序。迁移后新增的记录留在新库中。

首次搜索试验见 [first-use.test.ts](src/first-use.test.ts)。签名样本提供搜索入口与目标页的有限特征。客户端按应用、版本、语言和页面结构匹配，核对唯一搜索控件、R0 决策与落点。通过整轮核验后，现场子图保存在来源包下，撤回后移除。旧格式的复验条件见下文。

桌面按所选分区请求更新，签名查询携带匿名安装 ID、客户端版本、引擎主版本和应用包名摘要。云端可用公开包名识别该应用。应用具体版本与语言在本机核对。独立联调 CLI 可省略应用过滤条件。按应用和引擎主版本分别生成清单，列出页面、适用范围和每条导航所需的验证样本。安装与召回都会复核依赖，缺少样本、签名不符或引用其他应用时整包拒绝。旧包按原有签名和复验规则读取。

### 灰度观察与回退

每次内测、扩量和恢复分发时保存按安装区分的累计计数。新阶段只统计新增任务，重新授权后以新窗口的计数为准。设置 `rollout.baselineSuccessRate` 和 `rollout.maxSuccessDrop` 可限定相对基线允许下降的百分点，例如 0.97 和 0.02 要求至少 95%。这条限制与 `minSuccessRate` 取更严格的值。达到使用安装数和观察时长后，成功率低于要求或平均费用超过已配置基线增幅时，服务自动暂停分发。费用缺测时禁止扩量。发布人可以在复查后恢复，此时重新计算观察窗口。

客户端在结束运行时按实际派发步骤关联异常提交信号、超出公共导航范围的写入和跨应用落点。本机先停用异常包，授权贡献的设备在下一次空闲同步优先报告事故计数。Cloud 收到后立即撤回该包，其他安装在下次联网同步时处理签名撤回单。仅接收档不发送使用统计。服务在拉取、回执与发布操作时复查条件，每分钟执行维护检查，每日重新聚合清理过期记录。

### 真机隔离对照

在独占的测试手机上打开小红书首页。设置 `LOOP_FIRST_USE_PHONE` 为评测设备序列号，在仓库根目录运行 `cargo test --locked -p loop-core --lib device_first_use_pairs -- --ignored --nocapture`。测试会在该应用搜索露营、咖啡、书桌，停在最后一次结果页。Rust 宿主运行真实引擎，模型传输由[本机测试脚本](scripts/device-first-use.ts)替代。独立临时分区 A/B 在同一设备上分别贡献入口，隔离服务生成试验包，直接验签安装到 C1/C2。C1、D1、D2、C2 按此顺序运行，对照端知识为空。结束时检查两次实际命中、独立终点和撤回后状态，临时分区随测试清理。该路径用于审核前获取证据。真实安装来源、管理 API、授权更新与线上模型按各自验收记录核对。

「设置 → 常用设置 → 隐私与体验 → 撤回已提交的手机操作反馈」按本机当前部署身份处理全部手机和应用。用户确认后关闭同步并清理待发队列。服务器按安装签名删除在线库中的上报包、安装统计、使用和安装回执，重算汇总并对证据不足的相关候选签发撤回单。保留匿名公钥登记、时间界限和已签发包的版本记录。离线时本机保留撤回进度，重新打开设置可重试。历史离线备份需由部署方另行执行相应的留存和清退流程。

## 复现

仓库根目录执行。无需手机的回归会在随机回环端口启动临时实例、调用独立 CLI 并清理临时目录：

```bash
pnpm --dir cloud test
```

真机需已授权 ADB、手机有 curl。用**空的私有测试目录**生成临时签发密钥、两份独立安装身份及两组各 3 条合成运行（1 成功、2 失败）。不要提交或分享此目录。重复初始化不会覆盖密钥。

```bash
node cloud/scripts/smoke.ts init tmp/evolution-smoke
```

启动 `evolution-local` 预览配置，或在独立终端运行：

```bash
node cloud/scripts/serve.ts --config tmp/evolution-smoke/config.json --port 18787
```

先从 `adb devices -l` 确认目标 transport_id，再把编号作为最后一个参数。以下使用编号 2，实际编号可能不同。已有端口映射时不要覆盖。

```bash
adb -t 2 reverse --no-rebind tcp:18787 tcp:18787
```

```bash
node cloud/scripts/smoke.ts exchange tmp/evolution-smoke 2
```

```bash
adb -t 2 reverse --remove tcp:18787
```

完成后停服并清理本次私有目录。省略 `exchange` 的最后一个参数则两路都由宿主发请求，不算真机验证。

## 桌面空闲维护（本机联调，默认关闭）

桌面每 60 秒检查一次。手机空闲时，宿主在整理、研究、复验队列和周期分析应答后发起同步。未配置手机模型时，宿主也会为已授权分区启动无模型端点的引擎，单独执行 `feedback.sync`。同步独立于分析的 24 小时门控和设备复验预算。HTTP 由 Rust 宿主发送。

仅为隔离的内部测试分区配置。保留现有设置，在 `settings.json` 顶层添加 `idleFeedback` 对象（不是 `idleLearning` 的子项）：

- `enabled`：必须为 `true`，且 `idleLearning.enabled` 不能关闭。关闭回流只需将 `idleFeedback.enabled` 改为 `false` 或移除该项。
- `scope`：已存在的 `phone-engine/<scope>` 分区目录名，精确匹配一个分区；`port`：本机测试服务端口，1024–65535。仅允许 `127.0.0.1`，不使用代理、不跟随重定向。
- `mode`：`aggregate`（仅统计）或另行授权的 `samples`（有限结构化样本）；`sinceMs`：本次授权的 Unix 毫秒时间。重新授权时应写入新的授权时间，避免覆盖关闭期间。只统计授权后启动且已结束的运行，不转发原有的全历史本地包。
- `phone-engine/<scope>/cloud/identity.json`：用 `cloud-exchange --installation <文件> --print-public-key` 预置的安装身份。将输出公钥和匿名 ID 分别登记到服务端 `clientPublicKeys` 和 `clientInstallations`，以 keyId 为键。`cloud/keys.json` 保存签发方公钥映射。私钥只留各自本地，普通设置中不放密钥。

首次满足条件即同步；有运行时每 24 小时生成一次授权快照，平时每 15 分钟拉取，失败或积压时每 5 分钟检查并遵守 outbox 退避。每次最多发 1 个上报包；待补回执优先于新拉取。`cloud/<授权摘要>/state.json` 和同目录 `outbox/` 跨重启保留进度。授权窗口、档位、端口、身份或验签公钥变更时隔离旧队列。每次 HTTP 前重新检查授权与空闲状态，超时不丢掉已有本地维护结果。下发只进分区 `knowledge/builtin.json` 的候选和待审表。

### 宿主联调复现

用上文 `init` 准备空目录并启动 `evolution-local`，不要先运行 `exchange`。然后在仓库根目录依次运行：

```bash
node cloud/scripts/smoke.ts prepare-idle tmp/evolution-smoke
```

```bash
cargo test -p echo-hand --lib idle_feedback_local_exchange -- --ignored --nocapture
```

可将 `LOOP_TEST_ENGINE_ROOT` 设为含 `loop-engine` 的绝对目录以验证打包引擎。每次换新目录和密钥重启服务。2026-12-17 源码引擎和 Bun 编译引擎分别通过：无复验预算、分析未到期，首次上报 1、候选 1、待审 1、回执 1；紧接的第二次返回 `not_due`。该测试直接调用桌面使用的维护函数，模拟空闲条件，不替代桌面 App 自然触发验收。

### 桌面 App 自然触发验收（2026-12-17）

用当前工作区编译的独立 macOS Tauri `.app` 和 Bun 引擎，隔离 HOME、应用标识、设置、数据库及手机分区。`prepare-idle` 只为种子安装上报并预置另一分区的合成轨迹；桌面端不调用手动同步命令，不缩短 60 秒定时器。隔离库只登记模拟手机，无真实账号、无设备执行任务，未配置研究模型。

- 12:41:02 UTC 桌面初始化，云端基线为 1 包、0 下发、0 回执。12:42:03 自动记录 `idle feedback: uploaded=1 pending=0 installed=1 warnings=0`。服务的 ingest、bundles、receipt 均为 HTTP 200。
- 共观察 6 轮维护，只同步 1 次。最终 2 个安装、2 个包、6 条运行；逐条核对运行 HMAC 和唯一应用哈希，全部匹配合成数据。`bnd-7396ff84cee37957` 与分区确认状态、候选、服务端回执一致。1 个 `candidate`、1 条待审提案，没有新增生效流程。
- 此次覆盖桌面定时调度与短期防重，不覆盖 15 分钟再拉取、24 小时再上报、模型研究或真实手机复验。

## 验收与边界

- 宿主客户端 `seed` 先发一个签名包，单安装不发候选。`phone` 的签名、outbox、验签和 `KnowledgeStore` 在宿主；手机经 USB 转发使用 Android curl 请求 HTTP，签名私钥不进入手机。没有在手机上运行原生 Loop 同步任务。
- `POST /v1/evolution/ingest`、`GET /v1/evolution/bundles`、`POST /v1/evolution/bundles/:id/receipt` 均核验安装级请求签名（方法、含查询的路径、毫秒时间、正文以换行连接，允许五分钟时差）。上传包另验 Ed25519 和 SHA-256。`clientPublicKeys` 和 `clientInstallations` 分别把 keyId 映射到公钥和匿名安装 ID。配置仅接受受信的本机操作者生成的独立测试密钥。
- `GET /health` 和 `GET /v1/evolution/status` 只返回健康状态和计数。累计快照取每安装、客户端/引擎版本、app 范围的最新一份；存储保留签名原包。按规则生成失败研究项和待审提案，只提炼受限导航技能；不下发守卫或自动晋升。HTTP 只返回最新兼容包，重复回执按安装、包和结果幂等。
- 2026-12-17 在 Android 15 上以两套新密钥分别跑通。第二轮 `fb-c6402b5201d38849` → `bnd-02bc4cb659f9e0e9` → `cloud.flow.af6a25e1ec51`。服务日志：两次 ingest 200，拉取和回执各两次 200；状态为 2 个安装、2 个包、6 条运行、1 个研究项、1 个反馈包、1 条回执。宿主仅有 1 个 candidate，0 个生效流程。
- 此处研究项由规则归类。旧格式自动下发仅在关闭注册且未配置管理成员的本机联调中使用，首次导航候选始终需要审核和发布。

## 候选技能只读复验与晋升（2026-12-18）

`idleFeedback.skillTrials` 默认 `false`。明确开启后，只有已授权分区且空闲学习有预算时，`knowledge.revalidation_queue` 才会在每轮加入至多一条 `skill_trial`。安装本身不会触发设备动作。`run.start` 用 `origin: revalidation`、本地 `playbookId` 和 `trialSkillId`，不传互动许可。

自动复验仅接受有至少两份按候选 ID 绑定的签名成功样本的导航步骤。云端每安装最多保留一份对应回放。分区应用哈希、唯一的本地同序流程、每步可识别的页面图节点缺一不可。没有本地锚点的技能继续隔离。执行时须唯一定位控件、逐步匹配页面指纹，遇弹窗、输入焦点、非 R0、守卫拒绝、错页或无变化即停止，不允许模型接管。复验不参与云端统计。失败冷却 24 小时，累计三次后停止自动重试。

晋升保存在 `knowledge/builtin.json`，按分区和本地流程模板供聊天任务召回，不覆盖本地技能或冒充本地流程的成功记录。密钥失效、签名不符、过期、回滚、找不到原流程时不召回。旧包没有绑定样本时不会自动晋升。合成回归见 `src/exchange.test.ts` 和 `scripts/trial-smoke.ts`。

### Android 15 真机验收（2026-12-18）

使用独立 Tauri 桌面实例、Bun 编译引擎和本地签名服务；两组上报是合成样本，本地锚点来自真机系统设置「电池信息页 → 设置首页」。本轮没有连接生产服务或上传真机屏幕。

- 00:36:29 UTC 首次空闲调度安装 `bnd-ec72d43bbe10dc02` 的 `cloud.flow.2a33b64e7564`。测试实例在复验前退出，未确定退出原因。重启后保留原候选，00:38:48 UTC 由下一次自然调度执行，未手动改候选状态或计时器。
- 起点 `9a5612bd77a4ff49`，唯一动作 `act.back`，守卫判为 R0、放行，执行成功且画面变化，终点 `6711daa8c73b7ddc`。复验 `success`，账本耗时 2468 ms，模型调用 0，候选落盘 `promoted`。
- 普通任务复测首次因测试路由未启用任何画面能力在动作前退出。改用仅指向回环、支持控件树的测试配置后，`trigger=user` 的 `via_skill` 命中相同技能和包，真机返回成功、零模型调用。即时观察处于过渡帧，稳定后重新读屏匹配设置首页。刻意限制为 1 步，所以普通任务最终 `aborted`，仅验证召回与动作，不算整轮成功。按回滚 ID 撤销后重新打开知识库，已晋升技能召回数为 0，原流程未变。

### 过渡帧修复后真机复测（2026-12-18）

- 同一 Android 15 设备，独立桌面实例自然拉取本地签名包 `bnd-ec6d8e87669ceeae`，下一轮空闲维护自动复验并晋升 `cloud.flow.2a33b64e7564`。账本耗时 3456 ms，零模型调用；未修改设备上的任何设置。
- 普通 `loopd errand` 使用三步测试预算，为完成判断留出空间，不改产品硬预算。连续三次均为 `RunFinished: success`，每轮只执行一个 `act.back`，均经 R0 放行、命中同一 `via_skill`，轨迹从 `9a5612bd77a4ff49` 直接到 `6711daa8c73b7ddc`。每次普通任务分别请求一次规划、一次独立核验；这两个端口使用临时回环规则适配器，核对实际前台 Activity、设置首页控件及裁判收到的返回动作证据，不代表线上模型测试。

## 生产主机私有验收（2026-12-18）

- 独立 `loop-evolution.service`（见 `../deploy/loop-evolution.service`），仅监听 `127.0.0.1:18788`。部署目录 `/data/loop-evolution`，`current` 指向 `releases/release-20261218-01`，SHA-256 `2e41d91a2673d5a0b15d84d2cb8cd08ff3af493c004bd29ede448b12eb7ba0aa`。使用 Bun 1.4.4 的 `bun-linux-x64-baseline` 编译 `cloud/scripts/serve.ts`。服务端独立生成 Ed25519 密钥，systemd LoadCredential 注入配置，只允许服务写 `state/`。不经中继、TURN 或已有的公网网关。
- SSH 临时转发后，用两份独立合成身份提交 6 条运行。服务端回执 `fb-1cfa888ec345edaa`、`fb-fd8a52397df6a95b`；反馈包 `bnd-e69d94a4e2779cdc`，技能 `cloud.flow.271c34d2b069`。安装回执幂等为 1，1 项失败研究。客户端隔离副本在内存模拟设备上一次只读导航、零模型调用，完成晋升并回滚。不是生产手机实测。
- 已撤销两份临时授权，合成状态移至仅管理员可访问的 `archive-20261218/synthetic/`，活动库为空，服务已开启自启动。外部客户端无法直连。后续验收需单独登记安装公钥并提供签发公钥，不得分发签发私钥。首次发布没有旧版本，回退时仅停用并禁用 `loop-evolution.service`，保留 `state` 与私有配置；以后更新先备份状态，失败时切回旧 `current` 并重启该单元。
