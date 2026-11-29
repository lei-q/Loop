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

`loop_*` 命令共 175 个，已进表 150 个。**没进表的 25 个手机一律调不到**（返回 `unavailable:`），分两类：

- 本来就只能在电脑上做：新增 MCP / Hook / 插件 / 技能的安装与导入（`loop_mcp_save`、`loop_hook_save`、`loop_import_*`、`loop_*_install_*`）、电脑上的 Loop 账号登录注册（`loop_login`、`loop_logout`、`loop_register_*`、`loop_forgot_*`、`loop_login_window`、`loop_account_key`）、云机密钥（`loop_set_cloud_keys`）、打开目录和日志、导出到电脑文件（`loop_save_*`、`loop_files_from_phone`、`loop_transfer_pull`）、`loop_usb_to_wifi`。
- 手机端需要、但还没处理（依赖 `AppHandle` 或要先想清楚）：`loop_recharge_order`（支付后轮询订单）、`loop_phone_files`。

`src-tauri/src/commands.rs` 里不带 `loop_` 前缀的命令是旧的开发者墙，不在手机范围。

### P1 进度：中继通路（协议 v0，未加密）

- `crates/loop-proto`：帧类型（`hello` / `welcome` / `presence` / `req` / `res` / `evt` / `error`，JSON，按 `t` 分型）和一个小客户端 `Link`。宿主、手机端 Rust 侧、命令行共用，不会各写一份。
- `crates/loop-relay`：`Router` 是纯逻辑（谁在线、帧去哪），再包一层 WebSocket。规则都有单测：
  - 账号之间互不可见；请求里的 `from` 由中继填写，设备伪造不了。
  - `res` 送给中继记录的发起者，不信宿主写的 `to`。
  - 宿主掉线，正在等它的请求立刻返回 `host-offline`，并向设备发 `presence`。
  - 同一 id 重连会顶掉旧连接，旧连接退出不影响新连接。
  - 设备不能发 `evt`，宿主不能发 `req`，违规即断开。
  - 每个连接有发送队列上限，积压过多的对端被断开，不拖累别人。
- 宿主端 `src-tauri/src/relay_link.rs`：外连中继、断线退避重连、把手机的 `req` 交给 `dispatch::call`（身份是该手机，`Origin::Remote`），EventBus 的事件转发为 `evt`。
- 试用：
  ```
  loop-relay serve --listen 127.0.0.1:7878 --token <t>
  LOOP_RELAY_URL=ws://127.0.0.1:7878 LOOP_RELAY_TOKEN=<t> LOOP_RELAY_ACCOUNT=me pnpm tauri dev
  loop-relay call --token <t> --account me --host host-<主机名> loop_today
  ```
- **还没有的**：端到端加密、扫码配对和吊销、Loop 账号 JWT 鉴权（现在是共享 token）、推送、TURN、防睡眠、离线告警。手机的生物识别证明协议 v0 里没有，所以远程调用一律按「未确认」，`Confirm` 级命令从手机调会得到 `confirm-required:`。手机断线时释放它持有的接管锁，也还没接（宿主尚不知道设备离开）。
- 实现上没有用 axum：先只用 `tokio-tungstenite`（与 `ws.rs` 一致），等要加 HTTP 接口（健康检查、JWKS、推送回调）时再引入。

## 5. 事件

| 事件 | 说明 |
|---|---|
| `changed` | orchestrator 有变化，页面应刷新 |
| `chat-delta` | 流式回复片段，**新增 `threadId`** |
| `approval` | 工具审批提问 |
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
- 手机断线时要释放它持有的锁（`Holders::release_all`），由 P1 的中继连接在检测到断线时调用，还没接。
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
- `webrtc-rs` 直通 scrcpy H.264 要先做 spike；备选：中继 WSS 传 H.264，手机 WebCodecs 解码（iOS 16.4+）。
- 国内推送通道（个推 / 极光 + 各厂商）需要企业主体和备案；App Store 对远程控制类应用要求写清用途。
- TURN 成本：按积分计量，限制单账号并发流数量。
- 多个宿主进程若指向同一数据库，没有跨进程协调（见现状：桌面 `loop.db` 与 loopd `loop-dev.db` 默认不同）。多宿主 = 多份独立数据，不是同一份数据的多个入口。
