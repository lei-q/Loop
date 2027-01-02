# LOOP 会议空间

会议空间迁移会声的会议能力，数据保存在 Loop 应用数据目录的 `meetings/` 下。录音、屏幕录制、实时字幕、会后本地转写、发言人分段、文字稿编辑、重点、纪要、问答、洞察和导出都由独立会议引擎处理。

## 范围

会议空间不读取会声的想法、日历、人物、声纹库、设置、密钥或独立视频库。发言人改名只写入当前会议的 `result.json`，不会建立跨会议人物档案。

历史导入会复制会声 `data/recordings`、`data/favorites` 或单场会议目录中的会议文件。导入会跳过 `speakers.npz`、密钥、全局配置和无关模块，原目录不修改。相同目录编号或相同导入文件哈希会跳过。

## 引擎

桌面端通过 `meeting_call` 启动 `src-tauri/resources/meeting/bridge.py`。引擎使用 JSON 行协议与 Rust 宿主通信。录音和转写状态由宿主保留，切换空间不会停止录音。AI 纪要、校对、翻译和会后问答只通过 LOOP Agent 的 `sma_text` 请求模型，原始音视频不发送。

第一次使用录音、导入或模型时，会议设置会按需建立 Python 3.11 或 3.12 虚拟环境。Windows 设备会按检测结果安装 CPU 或 NVIDIA CUDA 版 PyTorch。会声历史文字稿可以在没有语音依赖时阅读和导入，重新转写前需要完成安装。

## 验证

- `node --test scripts/check-spaces.test.mjs`
- `pnpm build`
- `cargo check -p echo-hand --lib`
- `python scripts/smoke-meeting.py http://127.0.0.1:5173 target/meeting-check`

需要真实语音验证时，使用隔离 `LOOP_MEETING_DATA`，不要指向日常 Loop 数据目录。
