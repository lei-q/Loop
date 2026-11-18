# 云机（vmaos）接入 · 调研记录

> 状态：已接入并实测通过（2026-11-18，一台 Android 14 云机）。文档：用户整理的 `vmaos-openapi-接口文档.md`；SDK：`@vmaos/webrtc-sdk` 0.3.2。

## 已确认（来自 cloud.vmaos.com 前端代码里的接入说明）

**WebRTC 投屏（单控）**
1. 业务后端用 AK/SK 调 `POST /open-api/phone/connection-ticket`，传 `phoneCode`；`durationMs` 5000–300000，缺省 25000。签名规则见「API 概览」。
2. 返回一次性、短期有效的连接票据；前端用官方 SDK 拿票据建立 WebRTC 连接。重连时重新取票据，离开页面时销毁 SDK。
3. AK/SK 只能放后端。对 Loop 来说「后端」就是本机的 Rust 进程：AK/SK 存在本机（和模型 Key 一样），前端只拿票据。

**群控**：`POST /open-api/phone/group-connection-ticket`，`mainPhoneCode` + `followerPhoneCodes`（主从合计 ≤ 100，同一 AK 租户、在线）。主控一路 WebRTC，从控走 WebSocket 控制。另有 `issuePhoneScreenshotToken`（从控预览截图）。

**SDK 能力**（从打包代码看到的消息类型）：点击、手势、滚轮、文字/中文输入、剪贴板双向（`ClipboardData` / `CloudClipData`）、清晰度切换、截图、断线重连事件。

**ADB**：管理后台有「ADB 会话」（创建会话 34001、重签 ADB 密码 34002、停止 34003），会话有连接期限和硬期限；网页终端走 `wss://…/debug-gateway/shell`（一次性票据）。

## 还需要（登录后的文档）
- 「接口调试」里 ADB 相关接口：创建 ADB 会话的请求和返回（SSH 主机、端口、用户、密码 / 密钥，隧道到手机 adbd 的端口）。
- WebRTC SDK 的 npm 包名和单控示例（租户配置里的 `sdkPackage` / `samplesUrl`）。
- API 概览里的签名算法。

## 接入方案（拿到上面这些后）
- 设置里加「云机账号」：AK/SK 存本机。
- 添加手机 → 云机：列出租户下的云机，选一台。
- ADB：Loop 建 ADB 会话 → 本机起 SSH 本地端口转发 → `adb connect 127.0.0.1:<port>` → 和自有手机一样跑技能、读界面。会话到期前自动续期。
- 画面：云机用 WebRTC SDK（票据由 Rust 侧签名获取），替代 scrcpy；接管、剪贴板走 SDK 的通道。

## 实现（2026-11-18）
- `crates/loop-device/src/vmaos.rs`：HMAC-SHA-256 签名（Canonical Request 九行，SK 为 BASE64URL 32 字节）、`connection-ticket`、34001 创建 / 34003 停止 / `adb-sessions/info`，SSH 隧道（系统 OpenSSH，密码走 SSH_ASKPASS 环境变量不落盘，网关 Ed25519 公钥钉在私有 known_hosts）。
- 引擎每轮看门狗检查云机隧道，断了重建会话并 `adb connect 127.0.0.1:<port>`，更新手机的 adb 地址。
- 界面：设置 → 云机填 AK/SK（写 `~/.loop/settings.json`，权限 600）；添加一部手机 → 云机（填编号）。云机的大画面（画中画、概况、设备）走 WebRTC SDK，未接管时不可操作；右侧缩略图走 adb 隧道。

## 实测（2026-11-18）
- 签名：首次即通过，`connection-ticket` 返回 `signalServerUrl / roomId / token / turnServerUris / expiresAt`。
- ADB：租户策略限制时长，超限返回 422「ADB 参数不合法」→ 依次降低通道时长重试；同一云机已有未结束会话时（409504001）直接复用它的 sessionId。会话就绪 → SSH 隧道 → `adb connect` 成功。
- 隧道上：读界面（13 个节点 + 截图）、scrcpy 画面、剪贴板双向都正常。
- WebRTC：720×1280 画面正常。票据只能用一次：React 开发模式下组件挂载两次会把票据用掉，返回 10015 AUTH_FAILED；现在延迟 300 ms 再取票据，被立即卸载的那次不会消耗票据。
