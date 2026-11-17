# Echo Hand

桌面端 Android 多设备投屏与群控工具（Tauri 2 + Rust + React）。路线图：群控 → 账号/代理 → 定时任务 → AI Agent。

## 当前功能（M1 群控 MVP）
- 设备发现：USB、WiFi ADB、远程/云手机（`IP:端口`），远程地址自动记忆并在启动时重连
- USB 设备一键切换为 WiFi 连接
- 网格墙多路投屏（基于 scrcpy-server 3.3.1 + WebCodecs 硬解），单机放大操作
- 鼠标点击/拖动/滚轮、右键返回、键盘输入、粘贴中文
- 同步操作（一控多）：坐标归一化，不同分辨率设备也能点到同一相对位置
- 批量：主页/返回/多任务/电源键、文本输入、启动 App、shell 命令、安装 APK、推送文件（自动媒体扫描）、重启
- 设备别名、分组、标签、备注（SQLite）

## 环境要求
- Rust、Node 20+、pnpm
- adb（Android platform-tools）。GUI 启动时找不到 adb 可设置环境变量 `ECHO_HAND_ADB=/path/to/adb`
- 手机开启「开发者选项 → USB 调试」；部分国产机还需开启「USB 调试（安全设置）」才能注入点击

## 开发
```bash
pnpm install
pnpm tauri dev
```
crates.io 访问慢时可用镜像（仅当次生效）：
```bash
CARGO_SOURCE_CRATES_IO_REPLACE_WITH=rsproxy CARGO_SOURCE_RSPROXY_REGISTRY=sparse+https://rsproxy.cn/index/ CARGO_REGISTRIES_RSPROXY_INDEX=sparse+https://rsproxy.cn/index/ pnpm tauri dev
```

## 架构
- `src-tauri/src/core/`：与 UI 无关的设备节点逻辑（adb、scrcpy 会话、控制协议、H.264 SPS、存储），后续可拆成独立节点进程支持多主控机
- `src-tauri/src/server.rs`：本地 WebSocket（随机端口 + 启动令牌），`/video/<serial>` 推 H.264 包，`/control` 收 JSON 控制指令（每条带目标设备列表，即一控多）
- `src/lib/stream.ts`：Annex-B → AVCC 转换 + WebCodecs 解码，落后时跳到下一个关键帧
