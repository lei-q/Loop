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
- Rust、Node 22.18+、pnpm、Bun、sh
- adb（Android platform-tools）。Loop 启动时会检查，没有就自动下载到 `~/.loop/platform-tools`；也可在 设置 → adb 里手动指定
- 手机开启「开发者选项 → USB 调试」；部分国产机还需开启「USB 调试（安全设置）」才能注入点击
- 中文输入需要在手机上装 ADBKeyboard（github.com/senzhk/ADBKeyBoard）：`adb install ADBKeyboard.apk && adb shell ime enable com.android.adbkeyboard/.AdbIME`。小红书回复框不接受 `input text` 和剪贴板粘贴

## 打包
```bash
pnpm release        # 编译模型进程和手机引擎，再打 Loop.app / dmg（mac）或安装包（Windows）
```
所有配置（每项能力用哪个模型：Provider / Protocol / API Key / Model / Price / Json，云机 AK/SK，adb 路径）在 设置 页里改，保存在 `~/.loop/settings.json`（Windows：`%USERPROFILE%\.loop\settings.json`，权限 600），应用、`loopd` 和模型进程共用；第一次启动会把旧的 `.env` 导入一次，之后不再读 `.env`。7 天无人值守测试见 `doc/SOAK.md`。

## 开发
```bash
pnpm install
pnpm tauri dev
```
Windows 上，若命令行找不到 `sh`，启动脚本会通过 `git` 查找 Git for Windows 自带的 `sh.exe`。

开发版和安装版默认共用工作库，同一时间只能运行一个。启动开发版前，请先确认手机上的任务可以停止，再从系统托盘选择「退出 Loop」。关闭窗口仍会保留后台进程。

crates.io 访问慢时可用镜像（仅当次生效）：
```bash
CARGO_SOURCE_CRATES_IO_REPLACE_WITH=rsproxy CARGO_SOURCE_RSPROXY_REGISTRY=sparse+https://rsproxy.cn/index/ CARGO_REGISTRIES_RSPROXY_INDEX=sparse+https://rsproxy.cn/index/ pnpm tauri dev
```

## 架构（Cargo workspace）

[架构核对、进程职责与验收方法](doc/ARCHITECTURE.md)

- `crates/loop-storage/` 管理 SQLite、FTS5 和按版本升级的迁移。资产、长期记忆、调度、策略和协议分别位于 loop-assets、loop-memory、loop-scheduler、loop-policy 和 loop-protocol。
- `crates/loop-device/`：设备层，不依赖 Tauri。adb、scrcpy 会话与控制协议、H.264 SPS、本地 WebSocket（`ws.rs`）、UI 树解析（`uitree.rs`）、`observe`（截图 + UI 树 + 前台 App）与 `act`（点按 / 滑动 / 输入 / 按键 / 启动 / 停止）（`device.rs`）
- `crates/loop-core/`：领域编排、常驻工作进程和执行底座：
  - `skill.rs` 账号技能（Markdown）和已保存的脚本（YAML）、`selector.rs` 元素定位与读数（「1.2万」等）
  - `gateway.rs` 网关：接管时拒绝一切动作；验证码 / 付款 / 人脸 / 登录页冻结手机；没有放行令牌时点不了「发送」等提交按钮
  - `runtime/` 执行技能，提示词任务由模型根据当前页面选择动作，宿主核验控件、审核提交并保存结果；`runlog.rs` 步骤日志
  - `agent.rs` 与模型进程的 JSON-RPC 连接
- `agent/`：模型进程（TypeScript / Bun）。按用途选模型（`models/router.ts`），`locate` 看屏幕找元素。手机操作交给宿主和独立手机引擎执行
  - 记忆分层：关于你、Loop 自己的经验、账号、手机、App（`loop_core::memory`）。每次改动都留版本；推断出来的要你确认；每晚整理一次（`loop_core::dream`，评测在 `agent/eval/dream.ts`）。
  - 你自己的对话技能放在 `~/.loop/skills/`（`*.md` 或 `<文件夹>/SKILL.md`），对话会按描述自己用。
  - 桌面对话默认经过隐藏的 Alma harness（Rust 的 Alma adapter 负责线程、模型回合、Skill、MCP、handoff 和审批）。LOOP 业务库、业务规则和执行器仍由宿主掌握。`agent/` 里的 pi-agent-core / ai-sdk 代码保留给尚未切换的 legacy agent 路径和手机执行器，不是产品事实源。Alma 版本锁与升级门禁见 `integrations/alma/lock.json`、`scripts/check-alma-lock.mjs` 和 `docs/plans/loop-alma-backend.md`。
  - 对话的「思考」开关（输入框旁，浅 / 中 / 深）：`agent/models/thinking.ts` 判断当前对话模型能不能思考（pi 的模型目录 → 名字规则 → 实际问一次）。Anthropic 协议用自适应思考，OpenAI 协议用 `reasoning_effort`。被拒就去掉思考重来，并在 `settings.json` 的路由上记下 `thinking`（`yes` / `no` / `always`），换模型后清掉。各网关的实际行为可以用 `cd agent && bun eval/thinking.ts` 实测
- `skills/phone/xhs/`：小红书账号技能。抖音、快手、B 站和微博的资料同步也使用 `skills/<平台>/profile_sync/SKILL.md`。目录只读元数据，对话选用或账号任务开始时加载正文。
- `crates/loopd/`：无界面入口。W0 是设备调试命令行：
  ```bash
  cargo run -p loopd -- devices
  cargo run -p loopd -- observe <serial> both --out /tmp/loop-observe
  cargo run -p loopd -- bench <serial> 10
  cargo run -p loopd -- act <serial> '{"type":"tap","x":540,"y":1200}'
  cargo run -p loopd -- probe <serial> 60 60 --package com.xingin.xhs
  cargo run -p loopd -- check skills/{xhs,bilibili,douyin,kuaishou,weibo}/*/SKILL.md
  cargo run -p loopd -- run <serial> skills/phone/xhs/morning_check/SKILL.md --agent "bun agent/src/main.ts" --db /tmp/loop-dev.db
  cargo run -p loopd -- run <serial> skills/phone/xhs/read_stats/SKILL.md --agent "bun agent/src/main.ts" --account <账号id>   # 读数并存快照
  cargo run -p loopd -- explore <serial> <包名> "目标" --agent "bun agent/src/main.ts"   # 只读探索，起草技能
  cargo run -p loopd -- usage                                                        # 模型花费
  cargo run -p loopd -- job add <serial> <账号id> xhs.read_stats "at 07:30,19:30 jitter 10m"
  cargo run -p loopd -- serve --agent "bun agent/src/main.ts"        # 编排常驻；输入 take/give <serial> 接管/交还
  cargo run -p loopd -- drafts                                                       # 等你确认的回复草稿
  cargo run -p loopd -- send <draft_id> ["改后的文字"]   /   drop <draft_id> ["原因"]
  cargo run -p loopd -- post new <账号id> "一句要求" 图1.jpg 图2.jpg --agent "bun agent/src/main.ts"
  cargo run -p loopd -- post ok <draft_id> [--title ..] [--body ..] [--at HH:MM]        # 确认文案、推素材、排期
  cargo run -p loopd -- today                                                        # 每天早上一句话
  cargo run -p loopd -- trace <run_id>  /  flag <run_id> <seq> not_like_me "说明"      # 每一步、这一步不对
  cargo run -p loopd -- health 7                                                     # 对照 MVP 验收线的稳定性报告
  ```
  模型配置用环境变量：`LOOP_MODEL_<用途>=provider:model`、`LOOP_KEY_<PROVIDER>`、`LOOP_PROVIDER_<PROVIDER>=<OpenAI 兼容地址>`；Anthropic 用 `ANTHROPIC_API_KEY`。`LOOP_MODEL_LOCATE=stub:text` 是离线的文字匹配替身，只用于联调。

  IDE Agent 也可以通过 MCP 直接调用 Loop。启动高层桥接后，Codex、Claude Code 或其他支持 MCP 的 IDE 可以发现设备、观察页面、启动手机任务、轮询结果、读取轨迹并取消任务：
  ```bash
  cargo run -p loopd -- loop-mcp
  ```

  `loop_run` 每次接单时读取 Loop「设置 → 用哪个模型 → 手机操作」中的模型、供应商和数据共享选项。模型或密钥更新后，下次任务自动生效。无需在 IDE 中复制密钥或另建路由文件。未配置模型时仍可查看设备、观察页面和诊断。

  设置文件默认是 `~/.loop/settings.json`，也可通过 `LOOP_SETTINGS` 指定。旧的调试变量仍可覆盖桌面配置，`LOOP_MODEL_ROUTES_JSON` 优先于 `LOOP_MODEL_ROUTES`。要跟随桌面端，请勿设置这两个变量。

  在支持 stdio MCP 的 IDE 中，配置可以采用下面的通用形态，`cwd` 改成 Loop 仓库路径：
  ```json
  {
    "mcpServers": {
      "loop": {
        "command": "cargo",
        "args": ["run", "-p", "loopd", "--", "loop-mcp"],
        "cwd": "/absolute/path/to/Loop",
        "env": {
          "LOOP_ENGINE_DIR": "/absolute/path/to/Loop/engine"
        }
      }
    }
  }
  ```

  任务执行统一经过 `loop_core::engine_host` 和安全网关，MCP 不提供原始 adb 或坐标点击接口。每次运行都会返回 `runId`，`loop_get_run` 返回状态与最近事件，`loop_get_trace` 返回宿主审计和引擎轨迹，方便 IDE Agent 在失败后诊断并决定下一步。需要人工协助时，使用 `loop_answer` 回复当前运行。遇到提交类动作时，使用 `loop_confirm` 或 `loop_reject`，确认后的提交由引擎重新核对并只执行一次。
- `src-tauri/`：桌面端薄壳（命令转发、窗口）
- `src/lib/stream.ts`：通过 WebCodecs 解码 Annex-B 视频，优先使用硬件加速。同一手机的多个视图共享解码器，只有缩略图可见时由 Rust 服务筛选关键帧。
- 设备列表里的 👁 打开 Observe 调试页：截图、模型看到的 UI 树文本、各环节耗时，点截图或节点即在手机上点按

产品与技术文档见 `doc/`（`TECH_DESIGN.md`、`IMPL_PLAN.md`、`MVP.md`）。W0 实测记录见 `doc/W0_REPORT.md` … `doc/W8_REPORT.md`。
