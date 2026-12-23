# Loop 移动端（手机遥控器）

> 状态：设计已定（2026-11-29 访谈），尚未实现。分阶段计划见各节末尾「阶段」。
> 与「安卓伴随 App」不是一回事：伴随 App（`AGENT_ROADMAP.md` §三.7）装在**受控机**上，给 agent 提供无障碍和通知读取；
> 本文的移动端装在**用户的手机**上，是 Loop 的另一块屏。同一台手机两个角色可以并存（见「本机即受控机」）。

## 1. 目标

大脑（orchestrator、模型进程、SQLite、scrcpy）仍常驻在用户电脑（宿主）上。手机 App 是遥控器，功能和桌面端一致：
今天 / 需要你 / 草稿 / 审批、对话和交代的事、投屏与接管、账号 / 空间 / 设置 / 账单。

「无缝衔接」包含四件事，缺一不可：
1. 同一对话接着聊：电脑上聊到一半，手机能看到正在生成的那一轮，并继续发。
2. 状态实时同步：任务进度、需要你、草稿、设备状态两端一致。
3. 离开电脑也能被叫到：验证码冻结、待审批、草稿，用系统推送通知手机。
4. 手机上接管设备：看投屏、点按，交还后任务继续。

## 2. 已定决策

| 维度 | 决定 |
|---|---|
| 连接 | 自建中继 `loop-relay`；投屏优先 WebRTC P2P，打不通走 TURN |
| 平台 | iOS + Android 同时，Tauri 2 移动端 |
| 信任 | 同一 Loop 账号 + 电脑上扫码配对；端到端加密；电脑上可吊销手机 |
| 并发 | 接管锁只归一端，另一端只读，可一键抢回 |
| 电脑离线 | 手机显示最后状态（只读）；桌面防睡眠 + 托盘常驻；有排期任务时掉线推送告警 |
| 宿主专属功能 | 手机可看、可开关、可重启；新增 MCP / Hook、装 adb、导入 Claude Code、更新应用，一律提示回电脑 |
| 宿主 | 支持多宿主切换（协议不假设宿主是桌面端，loopd / 3588 盒子以后可当宿主） |
| 审批时效 | 按风险分级：对话工具审批分钟级；草稿 / 需要你 / 验证码冻结一直有效直到处理；超时一律拒绝并推送告知 |
| 中继带宽 | P2P 免费；走 TURN 的投屏按积分计费 |
| 本机即受控机 | 自动识别，不投屏，「接管」= 暂停 Loop 对本机的操作 |
| 推送 | 系统推送（APNs + 国内厂商通道），推送体不带正文 |

## 3. 架构

```
手机 App (Tauri mobile)          loop-relay (云)                 宿主 (桌面端 / 以后 loopd)
 src/mobile UI                    账号鉴权 / 宿主注册表             RelayLink
 RemoteTransport  ── WSS+E2E ──▶  在线状态 / 信封路由   ◀─ WSS+E2E ─  dispatch(cmd, args)
 Noise 会话 (Rust)                推送下发 / 离线告警               EventBus
 RTCPeerConnection ◀──── WebRTC 媒体：P2P 优先，失败走 coturn（计量） ────▶ webrtc-rs 视频轨
```

- 控制面：RPC、事件、WebRTC 信令都走中继 WSS。宿主主动外连。消息体是 Noise（`snow`）加密的信封，中继只看得到路由元数据。
- 媒体面：scrcpy 的 H.264 不重编码，直接作为 WebRTC 视频轨。手机用 WebView 原生 `RTCPeerConnection` 解码。触控走 DataChannel，消息格式沿用 `/control` 的 JSON。
- 云机（vmaos）不经宿主转发：手机向宿主要 `loop_cloud_ticket`，直连 vmaos。

## 4. 命令面与权限

所有命令统一经 `dispatch(cmd, args)`；桌面前端走 `loop_rpc`，手机经中继到同一个分发表。
每个命令带元数据 `remote: allow | deny | confirm`，**未登记一律 deny**，由远程分发层强制，不靠前端自觉。

| 级别 | 含义 | 例子 |
|---|---|---|
| allow | 手机可直接调用 | `loop_today`、`loop_threads`、`loop_messages`、`loop_chat`、`loop_errand_*`、`loop_phone_info` |
| confirm | 手机上需先过生物识别（Face ID / 指纹） | `loop_send_draft`、`loop_confirm_post`、`ext_approve`、`mcp_approve`、`plugin_approve`、`loop_recharge` |
| deny | 手机不可调用，UI 提示「请在电脑上完成」 | 新增 MCP / Hook、`loop_adb_*`、`loop_import_*`、`loop_update_now`、`loop_open_logs`、`loop_open_skills_dir`、`loop_login_window` |

### 迁移进度（`src-tauri/src/dispatch.rs`）

`loop_*` 命令共 197 个，已进表 170 个。**没进表的 27 个**（其中 `loop_rpc` 是入口自身）**手机一律调不到**（返回 `unavailable:`），分两类：

- 本来就只能在电脑上做：新增 MCP / Hook / 插件 / 技能的安装与导入（`loop_mcp_save`、`loop_hook_save`、`loop_import_*`、`loop_*_install_*`）、电脑上的 Loop 账号登录注册（`loop_login`、`loop_logout`、`loop_register_*`、`loop_forgot_*`、`loop_login_window`、`loop_account_key`）、云机密钥（`loop_set_cloud_keys`）、打开目录和日志、导出到电脑文件（`loop_save_*`、`loop_files_from_phone`、`loop_transfer_pull`）、`loop_usb_to_wifi`。
- 手机端需要、但还没处理（依赖 `AppHandle` 或要先想清楚）：`loop_recharge_order`（支付后轮询订单）、`loop_phone_files`。

`src-tauri/src/commands.rs` 里不带 `loop_` 前缀的命令是旧的开发者墙，不在手机范围。

### P1 进度：中继、配对、端到端加密（协议 v1）

**crate**
- `loop-protocol`：帧类型和一个小客户端。信封是 `sealed{kind, id, host, from, to, body}`，`body` 是密文；另有 `hello` / `welcome` / `presence` / `nack` / `gone` / `error`。中继只读信封，v0 里明文的 `req` / `res` / `evt` 已删除。
- `loop-relay`：`Router`（纯逻辑）加 WebSocket 服务。账号互不可见；`from` 由中继填，设备伪造不了；宿主掉线，等它的请求立刻得到 `host-offline`；设备断线会通知宿主（`gone`）；发送队列有上限。
- `loop-e2e`：加密、配对、生物识别确认。`Host` / `Device` 是纯状态机，`HostDriver` 把中继的帧翻译成动作，`loop-phone` 是命令行手机。
- 宿主端 `src-tauri/src/relay_link.rs` 和 `pair_cmds.rs`；设置里的「手机 App」页（`settings/Mobile.tsx`）。

**加密**（Noise，`snow` 库）
- 日常会话 `Noise_IK_25519_ChaChaPoly_BLAKE2s`：手机知道电脑的公钥，电脑记得手机的公钥，双方互相确认身份。一次连接一次握手，之后每条消息有自己的计数器，重放、乱序、篡改都会解密失败并结束会话。大于 60 KB 的内容自动切块。
- 配对 `Noise_IKpsk2_…`：二维码里有电脑公钥和一次性 32 字节码，码做预共享密钥，没扫过二维码的人完不成握手。码只能用一次，5 分钟过期。
- 配对要两道关：手机用码证明自己扫过二维码，电脑上用户点「允许」。证明之前不会弹窗，所以不会被人刷屏；点允许之前，这部手机什么命令都不能跑。
- 事件按手机各封一份（每部手机密钥不同），所以 `evt` 必须指定 `to`。

**生物识别确认**
- 手机有一把硬件保管的 P-256 密钥（Secure Enclave / Android Keystore，只在 Face ID 或指纹通过后才能签名），公钥在配对时登记。
- `confirm` 级命令必须带签名，签名内容是（会话握手哈希、请求 id、命令、参数原文）：换个会话、换个请求、改一个参数，签名都不成立。验证通过才把 `Origin::Remote{confirmed:true}` 交给 dispatch。签名无效直接拒绝（`confirm-invalid`）。
- 当前没有真手机，签名用 `softkey`（文件里的 P-256 密钥）代替，协议和验证是真的。

**配对流程**：设置 → 手机 App → 显示二维码 → 手机扫码 → 手机出现在页面上 → 点「允许」。已配对列表里可以「移除」：它不能再连，正在进行的会话结束，它接管着的手机还给 Loop。手机断线时同样会释放它接管的手机（接管锁的最后一环）。配对命令只有 Tauri 能调，不在 dispatch 表里，手机无法给自己或别的手机配对。

**文件**：电脑的密钥在 `~/.loop/host_key.json`，已配对的手机在 `~/.loop/paired.json`，权限都是 600。

**试用**：
```
loop-relay serve --listen 127.0.0.1:7878 --token <t>
LOOP_RELAY_URL=ws://127.0.0.1:7878 LOOP_RELAY_TOKEN=<t> LOOP_RELAY_ACCOUNT=me pnpm tauri dev
# 设置 → 手机 App → 显示二维码，复制二维码对应的文本
loop-phone pair 'loop://pair/…' --token <t>      # 然后在电脑上点「允许」
loop-phone call loop_today --token <t>
loop-phone call loop_send_draft '{"id":"…"}' --confirm --token <t>
```

**防睡眠**（`src-tauri/src/keep_awake.rs`）：配置了中继、并且至少配对了一部手机时，Loop 请求系统不要自动睡眠；配对或移除手机时自动开关。macOS 用 `caffeinate -i -s -w <pid>`（Loop 退出它也会结束），Windows 用 `SetThreadExecutionState`（见下文限制）。屏幕仍会熄灭；**笔记本合上盖子照样会睡眠**，手机会看到「电脑离线」。设置 → 手机 App 页显示是否已连上中继、防睡眠是否开启。

**中继设置**（`relay_link.rs`）：地址、账号、口令按这个顺序取第一个非空值：环境变量 `LOOP_RELAY_*` → 设置页保存的 `~/.loop/relay.json`（600）→ 安装包编译进去的默认地址（只有地址，`LOOP_DEFAULT_RELAY_URL`，发布流水线从仓库变量传入）。**账号（128 位随机）和口令（192 位随机）由这台电脑第一次启动时自己生成并保存，不进安装包。** 中继不带共享口令时（`loop-relay serve --accounts <文件>`，部署默认）：电脑第一次带着新账号连上来，中继记住口令的 SHA-256；之后只有带同一口令的电脑能代表这个账号。手机只带账号名连接（账号名来自二维码，和口令一样长一样随机），不需要口令，且只能连接：电脑不和没配对过的手机说话，别人也冒充不了电脑。账号名短于 24 字符或口令短于 32 字符不能建账号，一个中继最多 20000 个账号。账号表（`--accounts`）只存口令的哈希。设置页「保存并连接」立即换连，不用重启；「换新口令」换一个新账号和口令并移除所有已配对的手机（它们拿的是旧账号，本来也连不上），要重新扫码。自建、用 `--token` 的共享口令中继照旧：把共享口令填进设置页，并填进手机配对页。环境变量设了值时设置页只读。TURN 地址和密钥（`LOOP_ICE_SERVERS` / `LOOP_TURN_SECRET`，编译进安装包的默认值 `LOOP_DEFAULT_ICE_SERVERS` / `LOOP_DEFAULT_TURN_SECRET`）只在启动时读；TURN 密钥放进安装包的话任何人都能读出来并用你的 TURN 服务器，默认不要放。

**离线告警**：宿主每 60 秒向中继报一次 `status`（下一件要做的事的时间，来自启用的日常任务和排队中的 run，`view::next_task_at`）。中继记住每台电脑最后一次的报告；电脑掉线满 5 分钟、且下一件事在 30 分钟内（或已经过期），就判定「会错过任务」：
- 给连着的手机发 `alert{kind: "host-offline", host, since, next_task_at}`；
- 调用 `Notifier`（现在只写日志）。真正的推送要实现这个 trait：APNs、个推 / 极光，推送内容只带类别和电脑名，不带正文。
- 每次掉线只提醒一次；电脑回来就重置；掉线 14 天不回来的就忘掉。
- 阈值：`loop-relay serve --offline-after-min <分钟>`（默认 5）。
- 中继看到的是这台电脑下一件事的时间（元数据，不是内容）。中继重启后它会忘记各电脑的状态，要等电脑下次上报。

### P2 进度：手机 App 壳

**结构**
- `crates/loop-e2e/src/phone.rs`：手机端的连接对象。`pair()` 做一次性配对；`Phone::spawn()` 在后台保持会话：连中继、电脑在线就建加密会话、任一方重连就重建、断线退避重试；App 只看到 `call(cmd, args, confirm)` 和一串事件（状态、电脑的事件、告警）。有真中继测试：配对、调用与确认、事件、电脑掉线再回来（App 什么都不用做）、被移除后得知「已被移除」。
- `mobile/src-tauri`（crate `loop-mobile`）：Tauri 2 手机壳，很薄。命令 `remote_status` / `remote_pair` / `remote_call` / `remote_forget`；电脑的事件用桌面同样的名字转发（`loop://changed`、`loop://chat-delta`…），另有 `remote://status`、`remote://alert`。电脑要求确认（`confirm-required:`）时，壳自动带签名重发一次；其余拒绝原样交给界面。
- 前端 `src/mobile/`（入口 `mobile.html`，和桌面共用一个 vite）：`remote.ts` 是走 `remote_call` 的 Transport，页面直接用桌面的 `loop.*`。配对页、四个标签页：今天（需要你、草稿、账号）、对话（读）、手机（接管、交还、抢回）、我的。电脑不在线时顶部提示，所有写操作置灰。浏览器里 `/mobile.html?mock` 用示例数据预览，`&offline` 看离线样子，`&unpaired` 看配对页。

**在 Android 上跑**（已在 `Pixel_8_Pro_API_31` 模拟器上验证：配对、重启后用保存的配对恢复连接、今天页显示电脑的真实数据、「手机」页显示接管者和「抢回」）
- 需要：Android SDK 和 NDK 27、JDK 17、Rust 目标 `aarch64-linux-android`（模拟器 / 真机是 arm64；Intel 模拟器再加 `x86_64-linux-android`）。
- 首次生成工程：`cd mobile && ../node_modules/.bin/tauri android init --ci --skip-targets-install`（跳过 armv7 / i686）。**生成后要改两处**，已提交在 `mobile/src-tauri/gen/android/`，重新 init 会被覆盖，要重做：
  - `buildSrc/.../BuildTask.kt`：把 `node` + `tauri` 改成直接运行仓库的 `../../node_modules/.bin/tauri`（从 `pnpm tauri` 调会在仓库根目录找到桌面端的配置）。
  - `app/src/main/java/com/loop/mobile/MainActivity.kt`：给内容视图加系统栏和键盘的内边距（旧 WebView 不报 `env(safe-area-inset-*)`，标签栏会被导航条盖住）。
- 构建：`cd mobile && ../node_modules/.bin/tauri android build --debug --target aarch64 --apk`。窗口要加载 `mobile.html`（`tauri.conf.json` 里的 `url`）。
- 在模拟器上试：只往模拟器装并转发中继端口，`adb -s emulator-5554 install -r <apk>`、`adb -s emulator-5554 reverse tcp:17878 tcp:17878`。`adb` 守护进程重启会丢掉 `reverse`，连不上中继（`Connection refused`）时先重做这一步。
- 用 `adb input text` 输入长链接要分段（每段约 40 个字符），一次输入会被截断。
- 已知的坑：`Phone::spawn` 要在 Tokio 运行时里调用；应用启动时恢复保存的配对发生在没有运行时的主线程，所以手机壳用 `Phone::spawn_on` 指定 Tauri 的运行时（回归测试 `the_connection_can_be_started_from_a_thread_with_no_runtime`）。

**对话（手机上发消息、接着聊）**
- 手机和电脑看的是同一批线程：电脑上开头的对话，手机上能接着发；手机上新开的，电脑上也能看到。已在模拟器上用真实模型验证：电脑发了「hello」并得到回复，手机读到这条对话，再发一句，存进同一个线程，Loop 回复（含 Markdown 表格）。
- 复用桌面的 `chatStore`（`ask`、流式、未读）。**别人的回答**（电脑正在答、手机后打开线程）放在 `src/mobile/live.ts`：用 `chat-start` / `chat-delta`（带 `seq`）/ `chat-done`，中途加入时先取 `loop_chat_inflight` 的快照，再只应用 `seq` 更大的片段。`key` 加了随机后缀，电脑和手机同一毫秒提问也不会串。
- 「交代的事」卡片（回答、继续、停止、开始）和工具审批（只给「允许这一次 / 不允许」，「始终允许」留在电脑上）手机上都有。审批只在 App 连着的时候弹出；手机离线时电脑上问的不会补发（电脑 5 分钟后自己按「不允许」处理）。
- 发送时直接读输入框的当前值，按钮不抢焦点：输入法还在组合文字时点发送，文字不会丢，键盘也不会收起。
- 手机对话支持从系统文件选择器添加附件。附件通过 `loop_chat_upload` 加密传到宿主的短期暂存区，再复用桌面端的对话附件链路，单条最多 10 个、总大小 30 MB。@ 提及和 / 技能选择、思考开关、消息里的链接（`Markdown` 用的打开链接插件手机上没装，点了没反应）仍未接入。

**扫码配对**（已在 OPPO 真机 PFTM20 / Android 14 上验证：扫电脑屏幕上的二维码、电脑点允许、手机进入主界面；重启后用保存的配对恢复；忘掉后重新配对）
- 相机在页面里打开（`getUserMedia`），每秒约 8 次用纯 JS 的 jsQR 解码（`src/mobile/QrScanner.tsx`、`scan.ts`），不依赖任何原生插件。**不用官方 Tauri 扫码插件**：它依赖 Google Play 服务里的 ML Kit 条码模块（运行时下载），而国内安卓手机大多没有 Google 服务。
- 相机画面铺满屏幕，提示条和取消按钮叠在上面。扫到的不是 Loop 的码：提示后继续扫，不会误配对；口令已填就扫到后自动配对。权限被拒 / 没有相机 / 不支持：分别给出说明并引导到「粘贴链接」。
- Android 清单里要声明 `CAMERA`（手改了 `gen/android/.../AndroidManifest.xml`，重新 init 会被覆盖）；WebView 里 wry 会先向系统申请相机权限再放行页面。
- 电脑上的二维码显示为 300 像素；链接约 274 个字符。jsQR 在 300×300 像素、带模糊时仍能读出。要更稳可以缩短载荷（二进制编码、去掉电脑名），目前没有必要。
- 开发工具 `loop-fake-host`（`crates/loop-e2e`）：不开桌面应用也能连中继、出配对二维码（SVG）、自动同意、回几条固定数据，用来试手机端。
- 一个踩过的坑：配对成功后在异步命令里启动连接，不能再 `block_on`（会 panic：`Cannot start a runtime from within a runtime`，手机会一直停在「等你点允许」）。`runtime()` 先取当前运行时，取不到（应用启动）才用 Tauri 自己的，两条路径都有测试。
- OPPO（ColorOS）上 `adb` 不能清数据、不能撤销运行时权限，装包要在手机上点一下「安装」；密码框聚焦时截屏会被拦。`confirm()` 能用，但按钮是系统默认的英文。

**这一步的取舍**
- 配对用相机扫码（见下），扫不了可以展开「粘贴链接」。
- 中继默认不再用共享口令（见「中继设置」）；手机配对页的口令栏只给自建的共享口令中继用，一般留空。
- 手机的密钥和配对信息存在 App 私有目录的 `phone.json`；确认签名用软件密钥，没有 Face ID。移到系统钥匙串、把确认密钥放进 Secure Enclave / Keystore，是下一步。
- 手机页可以接管、交还和「看画面」（见下一节 P3）。

**还没有的**
- 手机 App 本体，以及它的硬件密钥和 Face ID 对接。
- 中继的 Loop 账号 JWT 鉴权（现在是电脑自己生成的账号和口令，或自建中继的共享口令）。公开中继没有注册限流，只有账号总数上限。
- 页面上目前没有显示二维码对应的文本，命令行手机要复制链接；真手机直接扫图。
- 推送本身（APNs、个推 / 极光）。离线告警已经做到「中继判断该不该提醒」，真正送达没连着的手机要接推送通道（见下）。
- 加密范围：命令、结果、事件内容。中继看得到的是：谁（账号、设备 id、昵称）、连哪台电脑、什么时候、多大的包、请求 id。
- 前向保密：握手之后的消息用双方的临时密钥保护，长期密钥以后泄露也解不开旧会话（握手第一条里的少量内容，如配对时的手机名，只受电脑长期密钥保护，保护较弱）。长期密钥泄露后别人可以冒充对方，要移除后重新配对。
- 没有对加密做第三方审计。

### P3 进度：看画面和在画面上操作（WebRTC，2026-12-01）

协议形态定为 WebRTC 直通（`crates/loop-rtc`，基于 `webrtc` 0.21.2）。手机页每部手机多一个「看画面」按钮，打开全屏画面；先「接管」再看，可以在画面上点按，另有「返回」「刷新画面」。

**怎么连**
- 手机在 WebView 里建 `RTCPeerConnection`（一路只收的视频、一条数据通道 `input`），等本机地址收集完，把完整 offer 作为命令 `loop_rtc_open` 发给电脑，电脑回答 answer。**不做 trickle**：信令只有一个来回。
- 信令走现有的加密命令通道，所以 SDP 里的 DTLS 指纹受 Noise 会话保护，中继不能把自己插在中间。视频和输入随后点对点，由 DTLS 加密，不经中继。
- `loop_rtc_open` 是 `Confirm` 级：看屏幕是电脑能给出的最私密的东西。`loop_rtc_close` 是 `Allow`。
- 手机离线、被忘掉（`drop_client`），或电脑与中继断开（`drop_remote`）时，对应的画面都会结束。

**视频**
- scrcpy 的 H.264 不重编码。`Framer` 把最新的 SPS/PPS 拼在每个关键帧前面；刚开始、丢帧之后、转屏之后，delta 帧一律丢到下一个关键帧。
- 手机跟不上时由发送端处理：丢到下一个关键帧并请求新的关键帧；屏幕不动很久没有关键帧时，每 2 秒再请求一次。不靠中继的队列（中继的兜底见第十节）。
- SDP 里的 `profile-level-id` 取自码流里真实的 SPS，再附上 Chrome 常见的几种，避免协商落空。

**输入**
- 数据通道上的 JSON 沿用本机 `/control` 的格式（`touch`、`scroll`、`key`、`back`、`text`），另有 `keyFrame`（解码器出问题时要新关键帧）。
- 除 `keyFrame` 外，每条消息都检查这部手机现在是否由这台手机持有接管锁（`may_control`），所以 抢回 立即生效。消息超过 8 KB 或不是合法 JSON 的直接丢弃。

**网络**
- 默认只用本机所在网络的地址，手机和电脑在同一个 Wi-Fi 即可。**`adb reverse` 只转发 TCP，转不了 WebRTC 的 UDP**，所以用 USB 加 `adb reverse` 的开发方式不经 TURN 就看不了画面。
- 不在同一网络时用 TURN。电脑上的环境变量：
  - `LOOP_ICE_SERVERS`：逗号分隔，例 `stun:host:3478,turn:host:3478?transport=udp`。
  - `LOOP_TURN_SECRET`：TURN 服务器的共享密钥（coturn 的 `static-auth-secret`）。不设时 `turn:` 地址会被丢掉并记一条警告，不会无凭据地提供。
  - `LOOP_ICE_RELAY_ONLY=1`：电脑和手机都只用中转地址，用来在能直连的网络里单独验证 TURN 这条路。
- **密钥只留在电脑上。** 电脑用它给自己和手机各生成一份临时凭据（coturn 的 REST 方式：用户名 `<过期时间>:<谁>`，密码是 `base64(HMAC-SHA1(密钥, 用户名))`，6 小时有效）。手机先调 `loop_rtc_ice`（`Allow` 级）拿到服务器列表和凭据，再用它们建 `RTCPeerConnection`，所以手机里从来没有长期密钥，泄漏的凭据自己会过期。

**部署：中继和 TURN（`deploy/`，docker compose，2026-12-01）**

一台公网机器上跑三个容器：`caddy`（`wss://` 的 TLS，证书来自 Let's Encrypt，自动续期）、`relay`（`loop-relay`，只经 caddy 到达）、`coturn`（TURN 和 STUN）。
- 文件：`deploy/docker-compose.yml`、`deploy/Caddyfile`、`deploy/coturn/turnserver.conf.tpl`、`deploy/relay/Dockerfile`、`deploy/.env.example`；仓库根的 `.dockerignore` 让构建只带中继需要的两个 crate。
- 起来：`cp deploy/.env.example deploy/.env`，填 `DOMAIN`、`TURN_SECRET`（`openssl rand -hex 32`）、`TURN_EXTERNAL_IP`（公网地址）、`TURN_LISTEN_IP`（网卡的内网地址），`chmod 600`，然后在 `deploy/` 下 `docker compose up -d --build`。`LOOP_RELAY_TOKEN` 留空：每台电脑自己生成账号和口令，中继记在卷 `relay-data` 里（不要删，否则电脑下次连上来会重新登记）；要共享口令才填它。国内网络下 `.env.example` 里注释了 apt、cargo 和镜像的替代源。
- 要开放的端口（入方向，0.0.0.0/0）：`80/tcp`（只用于 Let's Encrypt 验证和续期，必须长期开着）、`7878/tcp`（`wss://域名:7878`）、`3478/udp` 和 `3478/tcp`（TURN；UDP 被封的网络回退到 TCP）、`49152-49251/udp`（TURN 转发端口）。
- 域名的 A 记录要先指向这台机器，否则申请不到证书。
- **为什么是 7878 而不是 443：** 这台机器的 443 已被另一套生产服务（`fastsso-gateway`）占用，没有去改它。如果以后要用 443，需要给那个网关加一个 `webrtc.callfansai.com` 的站点，再把电脑和手机的地址去掉端口。
- **caddy**：只把 WebSocket 升级请求转给中继，其他请求返回 404；关掉了管理接口和 HTTP/3；证书和账号存在卷 `caddy-data` 里，不要删，否则下次启动会重新申请（Let's Encrypt 有频率限制）。
- **coturn**：`use-auth-secret`（临时凭据）；`external-ip=<公网>/<内网>`（这台机器是一对一 NAT）；`listening-ip` 和 `relay-ip` 绑内网地址；转发端口固定为 `49152-49251`；`no-tcp-relay`、`no-multicast-peers`、`no-loopback-peers`、`no-tls`、`no-dtls`、`no-cli`；`total-quota=60`、`user-quota=6`、`max-bps=1500000`（每个会话约 12 Mbit/s）；`denied-peer-ip` 屏蔽所有私网段、回环和链路本地：转发不到这台机器上的其他容器和内网。用主机网络，因为 TURN 要发出一百来个 UDP 端口并且要知道自己的公网地址。
- 三个容器都去掉了全部 capability（`cap_drop: ALL`）、不允许提权，中继的根文件系统只读、内存和进程数有上限。coturn 只加回 `NET_BIND_SERVICE`：它的二进制带这个文件能力，不在集合里内核就拒绝执行（退出码 126）。
- 本机保存：`~/.loop/turn-secret`、`~/.loop/relay-token`（都是 600）；服务器上它们在 `deploy/.env`（600）。
- 电脑端：什么都不用设，设置页里地址填 `wss://webrtc.callfansai.com:7878`（或构建时设 `LOOP_DEFAULT_RELAY_URL`）。要全用环境变量：`LOOP_RELAY_URL=wss://webrtc.callfansai.com:7878 LOOP_ICE_SERVERS=stun:webrtc.callfansai.com:3478,turn:webrtc.callfansai.com:3478?transport=udp LOOP_TURN_SECRET=<密钥>`。电脑和手机的中继客户端都内置 Mozilla 根证书（`webpki-roots`），不读系统证书库：Android 上 rustls 没有可用的系统证书库。
- 中继的口令现在经 TLS 传输。之前的手工部署（systemd 加 apt 装的 coturn）是明文 `ws://`，口令曾在网上明文传过，所以换成了新口令，旧的作废；服务器上旧的服务、配置和构建目录都已删除。

**已验证**（自动测试）：`loop-rtc` 的单元测试和回环测试，用真的 WebRTC 观看端对接 `RtcHost`——参数集先于画面、输入按接管锁放行、落后后在关键帧重新同步且不断开、同一屏幕只保留一个视图、坏 offer 不留残余；`dispatch` 里 `loop_rtc_open` 为 `Confirm`。

**已验证**（真机）：OPPO PFTM20（Android 14，WebView 117）与电脑在同一个 Wi-Fi，看到本机 USB 手机的实时画面；先接管再看，画面上点「消息」页签、「返回」键都生效；关闭后电脑端连接状态变为 closed。

**已验证**（TURN，2026-12-01）：
- 用 `turnutils_uclient` 在服务器上测：错密码被拒，过期的凭据被拒，用真实密钥生成的凭据能建立分配并转发（发 4 收 4，0 丢包）。
- 外部可达：从这台电脑测，UDP 3478 有应答（服务器看到的是我们的公网地址），TCP 3478 和 7878 能连。
- 真机：电脑和手机都设为只用中转（`LOOP_ICE_RELAY_ONLY=1`），OPPO 看到「Lay iPhone」的画面，先接管再看，点「消息」页签和「返回」都生效。服务器上抓包看到电脑和手机各自的端口与 3478 之间的收发（进 1156 字节、出 1154 字节），也就是数据经 TURN 转发，没有走直连。

**没验证的**
- 真正的局域网外：手机没有 SIM（`gsm.sim.state` 为 `ABSENT`），电脑和手机又在同一个 Wi-Fi 和同一个公网出口，所以**没有在手机走蜂窝网络、两边在不同 NAT 之后的情况下测过**。上面的 TURN 验证用的是「两边都只用中转」，证明了中转路径能用，但没有证明跨 NAT 的 STUN 直连打通率。
- 配对和命令经公网中继，用的是模拟电脑（`loop-fake-host`），不是真正的桌面端：所以公网中继下的**对话流式回复、接管、看画面**没有用真桌面端测过。
- 生物识别：手机壳的确认签名仍是软件密钥，「看画面」现在不会弹出指纹或面容（属 P4）。
- 延迟和帧率没有量化，只看了截图。
- 云机（vmaos）和多部手机同时看没试；只在 OPPO 的 WebView 上试过，iOS 没有。
- 日志里有噪声：电脑把 `feth` 虚拟网卡的地址也当候选发包，报 `No route to host`，不影响连接。数据通道建立时出现 `rtc_sctp: refusing first packet due to empty server_config`，数据通道最终可用，原因没查。

**已验证**（域名、TLS 和 compose，2026-12-01）：
- 证书：`webrtc.callfansai.com`，Let's Encrypt 签发，2027-03-01 到期；普通 HTTPS 请求返回 404，WebSocket 升级请求返回 101，明文 HTTP 请求 7878 被拒，80 端口跳转到 HTTPS。
- 用项目自己的客户端代码（`loop-protocol`）连 `wss://webrtc.callfansai.com:7878`：错口令被拒，对口令能加入；`loop-protocol` 里有一个测试保证 `wss://` 不会因为没编进 TLS 而被拒绝。
- compose 里的 coturn：错密码、过期凭据被拒，有效凭据能转发（0 丢包）；用域名从外部测 UDP 3478 有应答，TCP 3478、7878、80 能连。
- 服务器上原有的生产容器（`fastsso-*`、`hfs`）没有动，443 仍由它们占用。
- release 版 APK（`Loop-0.1.0-arm64-release.apk`，已签名）装到 OPPO PFTM20：用 `wss://webrtc.callfansai.com:7878` 扫不了码时粘贴配对链接，配对成功、「今天」页拿到模拟电脑的数据。服务器上的中继日志看到这部手机加入。

## 5. 事件

| 事件 | 说明 |
|---|---|
| `changed` | orchestrator 有变化，页面应刷新 |
| `chat-delta` | 流式回复片段，**新增 `threadId`** |
| `approval` | 工具审批提问 |
| `chat-start`（新） | 有人（电脑或另一部手机）问了 Loop：问题已存好，回答随后用 `chat-delta` 到。带 `key`、`threadId` |
| `chat-done`（新） | 这一轮结束（回答已存好，或失败）。看着别人回答的一端此时重新读这个线程 |
| `approval`（`closed: true`） | 现有行为：答复或超时后广播，所有端收起卡片；不另设 `approval-resolved` |
| `errand` | 交代的事进展 |
| `transfer` / `account` | 文件传输、账号状态 |
| `takeover`（新） | 接管锁变化，带 `holder`（客户端 id + 设备名） |
| `host-status`（新） | 宿主上线 / 下线 / 防睡眠状态 |

后加入的客户端先订阅 `chat-delta`，再用 `loop_chat_inflight(threadId)` 取正在生成的那一轮（`{key, text, timeline, seq}`），之后只应用 `seq` 大于快照的 `chat-delta`。用户消息先落库，回复在整轮结束时落库（现状）。

## 6. 配对与信任

1. 两端登录同一 Loop 账号。
2. 桌面「设置 → 手机」出二维码：`hostId`、宿主公钥、一次性码（短时有效，用一次作废）。
3. 手机扫码，交换公钥，Noise 握手；桌面弹窗确认设备名。
4. 中继记录 `host → devices{id, pubkey, pushToken, platform, revoked}`。桌面可吊销，吊销后中继立即断开该设备并拒绝重连。
5. 推送 token 只存中继，推送体只含类别和 id，App 唤醒后经 E2E 拉详情。

## 7. 接管锁

- `takeover` 状态增加 `holder`。谁接管谁能点；另一端只读，显示「xx 正在操作」，可一键「抢回」。
- 网关（`loop_core::gateway`）逻辑不变：接管时仍拒绝 Loop 的一切动作。
- 实现：`takeover.rs` 的 `Holders` 记「谁接管了哪部手机」，`loop_core` 里的接管标志位不动。`loop_takeover` 在被另一端持有时报错（消息里写明对方名字）；`loop_takeover_steal` 是抢回；`loop_takeover_holders` 列出当前持有者。每次变化发 `takeover` 事件（`{phoneId, holder}`，`holder` 为空 = 已交还），同时发一次 `changed`，只认 `changed` 的页面也会刷新。
- 手机断线时释放它持有的锁：中继发来 `gone`，`relay_link` 调 `takeover::drop_client`（忘掉手机时同样）；宿主自己与中继的连接断开时，调 `takeover::drop_remote` 放掉所有手机持有的锁（此时手机无法操作，也无法交还）。两处都只把接管标志放回 Loop 并发 `takeover` 事件，**不会**把这部手机上的「需要你」标为已处理，因为没有人处理过。窗口自己持有的锁不受影响。
- 本机即受控机：Android 版 App 暴露只读 ContentProvider 返回 `install_id`，宿主用 `adb shell content query` 匹配受控机并标「本机」；匹配不到允许手动标。

## 8. 离线与缓存

- 手机缓存最近的今天 / 会话 / 消息 / 草稿，离线显示「电脑离线 · x 分钟前」，所有写操作置灰。
- 宿主心跳上报在线状态和下一个排期任务时间；掉线超过 N 分钟且有任务临近，中继推送告警。
- 开启移动端后宿主阻止系统睡眠（macOS `IOPMAssertion`，Windows `SetThreadExecutionState`）。
- iOS 后台保不住 WSS：靠推送唤醒，再重连拉取。

## 9. 阶段

| 阶段 | 内容 | 依赖 |
|---|---|---|
| P0 | 宿主统一 RPC 入口 + EventBus + 命令元数据 + 对话 / 审批 / 接管多端化；`api.ts` 抽 `Transport` | 无 |
| P1 | `crates/loop-relay`、桌面 `RelayLink`、配对、E2E、防睡眠、离线告警、coturn | P0 的 dispatch / EventBus |
| P2 | `mobile/src-tauri` + `src/mobile/` 页面、`RemoteTransport`、本地缓存、多宿主切换 | P0 的 Transport；联调需 P1 |
| P3 | WebRTC 投屏与接管、云机直连、本机识别 | P1、P2 |
| P4 | 推送插件、生物识别、相册直传、系统分享、语音 | P1、P2 |

UI 可以先在浏览器 `/?mock` 下按 375×812 视口用 `src/loop/mock.ts` 开发，不必等 P1。

## 10. 风险与待验证

- P0 要迁约 205 个命令（`loop_cmds` 93、`ext_cmds` 34、`commands` 19、`account_cmds` 19 …）。机械但量大；远程默认 deny，所以没迁完只会「暂不可用」。
- 投屏走哪条路（2026-12-01 spike，`loop-e2e` + `loop-relay` 同进程、本机回环，release 构建，只测了经中继 WSS 的方案；后来选了 WebRTC，实现和真机结果见第四节 P3 进度）：
  - **WSS 经中继传加密帧，带宽和 CPU 都不是问题。** 按真实码流（6 Mbit/s、30 fps，90 kB 关键帧每 2 秒一个、其余 20 kB）以现有协议原样发（`Inner::Evt` 里放 base64，再被 `sealed` 包一层 base64）：电脑封一帧 0.32 ms，手机解一帧 0.20 ms，延迟 p50 0.97 ms / p95 1.35 ms / 最大 4.6 ms，线上字节是视频的 1.79 倍（5.1 Mbit/s 的视频占 9.1 Mbit/s）。不限速时中继一秒转 5000 多帧。这些数字不含真实网络和手机性能；1.79 倍来自两层 base64，加一种二进制消息就能去掉，所以真实带宽开销取决于是否改协议。
  - **但不能和命令共用同一条 Noise 会话，也不能在中继里丢帧。** 修之前，`loop-relay` 的 `push` 在手机队列满（`QUEUE` = 1024）时静默丢掉新帧：手机停读时电脑发 3000 帧，手机只收到前 1055 帧；之后再来的帧全部解不开（5 帧 5 个失败），因为 Noise 计数器有缺口，**连同这条会话上的命令也会一起失效**，只能重新握手。**已修（2026-12-01）**：事件（`evt`）发给落后的手机时、手机发给卡住的宿主的请求（`req`）没送到时，中继改为**关掉那个手机的连接**并通知宿主（`gone`，宿主结束这条会话），手机重连后重新握手，不再留下缺口。握手帧丢了不关，重试即可。视频一接进来，手机切后台或网络抖一下就会走到这条路径，所以 P3 的丢帧策略仍要由发送端负责（见下），中继只是兜底。
  - **所以 P3 的约束**：视频用单独的会话（或每帧带显式计数、可以丢的无状态加密），丢帧由发送端按「只丢到下一个关键帧」处理，并在手机慢时让电脑停发或降码率，不能靠中继的队列。命令会话保持按序、不丢。
  - 仍待验证：P2P 打不通走 TURN 的成功率和延迟；国产安卓以外的 WebView 与 iOS 16.4+ 的行为。`str0m` 0.26.0 没有试，选 `webrtc` 0.21.2 是因为它在维护且有可直接参照的 H.264 示例，不是比较过的结果。
- 国内推送通道（个推 / 极光 + 各厂商）需要企业主体和备案；App Store 对远程控制类应用要求写清用途。
- TURN 成本：按积分计量，限制单账号并发流数量。
- 多个宿主进程若指向同一数据库，没有跨进程协调（见现状：桌面 `loop.db` 与 loopd `loop-dev.db` 默认不同）。多宿主 = 多份独立数据，不是同一份数据的多个入口。
