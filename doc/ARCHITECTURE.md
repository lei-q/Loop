# Loop 架构核对与验收

对照基线为 main 的 d16fa2d，包含 v0.2.22。图中的方框代表职责。桌面进程和 Core 通过私有管道通信，设备会话和前台交互有各自的生命周期。

## 对照结果

| 设计 | 基线差异与判断 | 当前实现 |
| --- | --- | --- |
| 原版 React、业务空间、手机端 | 已存在。保留额外业务空间属于兼容已有用户数据的选择 | src/、spaces/ops、spaces/broadcast、spaces/business、mobile/。桌面开发入口为 pnpm tauri dev |
| Tauri 2 + Rust IPC Gateway | 已有桌面和配对客户端路由。后台工作进程的能力范围偏窄 | src-tauri/src/dispatch.rs 负责入口和远端权限。core_worker.rs 监管进程、匹配请求和回执、推送刷新事件。内部 Assistant 命令只在私有管道使用 |
| 独立常驻 Rust Core | 已有后台进程，意图、计划、预算和恢复仍分散在宿主，属于职责漏接 | crates/loop-core/src/worker.rs 与 ipc.rs 接管计划确认、工作单、预算检查、启动恢复、运营复盘、到期调度和后台 Agent。托盘期间继续工作，显式退出时随宿主结束 |
| 任务调度 | 业务逻辑已有，拆包漏做 | loop-scheduler 在事务中生成到期运行并推进下次时间。Core 负责触发，桌面只运行 serve_executor。独立命令行 loopd 保留无界面运行入口 |
| 固定资产 | 设备、账号、人设和快照混在核心库 | loop-assets 负责设备元数据、账号人设、时区、主题、统计快照和传输。loop-device 负责 ADB、scrcpy、H.264 数据和设备操作。跨域运营历史由 loop-core 的 cycle 汇总 |
| 长期记忆 | 分层记忆已有，缺独立边界和会话全文索引 | loop-memory 负责作用域、检索、版本和确认。loop-storage 负责 SQLite、WAL、迁移与 FTS5。第 50 次迁移重建历史消息索引，增删改触发器维护同步。短于三字符的检索保留 LIKE 扫描 |
| 意图、计划、验证、恢复 | 计划工具在模型和宿主之间漏接，分步写入存在并发缺陷 | task_intent、execution_plan、assistant、plan 和 phone_task/session 串起目标、确认、更新、执行证据和结果。工作单更新在同一事务中完成。重复确认沿用原回执 |
| 权限与预算 | 敏感界面规则和费用检查已有，部分模型方法漏检 | loop-policy 负责敏感页面、提交决策和账单预算。前台模型调用经 CheckBudget，后台委派在 Core 内检查。配对客户端确认和电脑操作审批由交互宿主处理 |
| Agent 进程管理 | 模型运行时与具体角色混在 agent/src | worker.rs 管理后台模型子进程和最多三个并行委派。engine.rs 管理交互模型、授权回调和设备句柄。角色按任务隔离上下文，共用运行时 |
| 专业 Agent | 研究、分发缺少独立角色，其他职责已有实现 | agent/planner 管理规划、角色和委派。research、publishing、operations、computer、phone 提供专业执行。reflection 负责总结、偏好和记忆整理。models、skills、mcp 负责模型、工具和扩展。agent/src/main.ts 保留 JSON-RPC 入口 |
| 通信协议 | 原 loop-proto 名称漂移 | loop-protocol 承载手机协议和桌面私有请求信封。业务命令在 loop-core/src/ipc.rs。engine/ 保留独立手机引擎及既有 JSON-RPC，宿主适配见 engine_host.rs |
| 本地模型与硬件加速 | 缺少可选本机推理入口 | 设置中选择 llama.cpp，连接本机 127.0.0.1 的 8080 端口。另行启动 llama-server 并加载 GGUF。电脑任务需要 Responses 和工具调用，手机任务仍需授权及相应视觉能力。macOS 的业务 OCR 由 native/vision.mm 调用 Vision |
| 原生投屏与群控墙 | 群控墙原先只走 WebCodecs，缺原生视频层 | DeviceScreen → src/lib/nativeMirror.ts → src-tauri/src/native_mirror.rs → native/mirror.mm。macOS 14+ 使用 VideoToolbox 硬解和 IOSurface 合成。页面重载清理图层。遮挡、部分可见、交互画布、解码异常及其他系统使用 WebCodecs |
| 验收与发布 | 旧测试分散，缺跨进程验收 | tests/core_ipc.rs 由桌面 Cargo 测试目标和 CI 调用。tests/native_mirror.mm 和 tests/local_inference.ts 为硬件与模型验收。scripts/ 负责桌面及两套运行时的构建 |

loop-e2e 负责端到端加密，loop-relay 和 loop-rtc 支持远程连接与实时画面。它们和 loopd 均有独立调用方。保留这些包可继续使用原有手机配对、远程投屏和命令行功能。

## 0.2.23 分支兼容

发布线的第 46 至 49 次迁移依次引入独立浏览器账号、创意、封面预览和账号资料。早期重构版的第 46 次迁移已创建 FTS5。升级时识别旧索引和浏览器账号约束，事务内撤下派生索引并回到共同的第 45 版，再顺序执行发布线迁移和全文索引重建。原始消息保存在 message 表中。

浏览器身份和资料授权存入 loop-assets，loop-memory 限制检索范围，Core 按话题归属组装账号上下文。飞书收录的授权、连接和预览下载由桌面负责，Core 通过私有 IPC 执行创意去重、内容修改、封面回写和资料授权变更。飞书密钥仅由桌面连接适配器使用。

## 从对话到下一轮计划

1. 对话按线程保存。规划器结合账号、手机、历史消息、长期记忆和当前工作单生成步骤。plan_set 和 plan_update 通过 Core 更新工作单。
2. 用户确认操作计划后，Core 校验目标设备、账号、技能版本和前置条件。校验失败回滚。调度器按设备时区、静默时段和周期产生待执行记录。
3. 后台文本委派通过 agent_run 领取。需要工具的交互委派按角色约束加载技能。分发角色做逐账号检查，实际发布走确认和发布队列。手机会话交由设备执行器和 engine，电脑任务交由 Codex 运行时。
4. 执行器回传事件、证据、费用和终态。回执与原线程、意图关联。可验证的数据进入账号快照和运营历史，偏好推断进入确认流程。后续唤醒及运营复盘读取最新结果决定下一步。需要人工确认的步骤停在等待状态。
5. Core 单独重启只恢复后台委派。桌面冷启动通过 RecoverHost 恢复手机、电脑工作。只有尚未取得运行记录的排队手机意图能自动续接。已经进入执行阶段的操作标记中断，供用户核对，避免重复发送或发布。

桌面与 Core 共享本地 SQLite。宿主直接读取部分视图，也处理交互式模型、系统级设备会话和执行回调。Core 的文件锁保证同一数据库只有一个后台调度进程。IPC 超时后调用方应核对已持久化的状态。

## 可重复验收

在仓库根目录执行，先按 README 准备依赖与桌面 sidecar。

~~~sh
pnpm build
bun test ./scripts
bun run --cwd agent typecheck
bun test --cwd agent
sh scripts/build-agent.sh
cargo check --locked --workspace --all-targets
cargo test --locked --workspace
cargo test --locked -p echo-hand --test core_ipc
~~~

接入已授权的 Android 测试手机后，可运行只读对话验收。测试在临时数据库检查电量、存储、前台应用、报告和重启读回。旧库迁移测试只传入含 desktop-copy.db 和 workspace.db 的副本目录。

~~~sh
cargo test --locked -p echo-hand device_query_chat_acceptance -- --ignored --nocapture
LOOP_IMPORT_TEST_DIR=/path/to/copies cargo test --locked -p loop-core migrate_copy_twice -- --ignored --nocapture
~~~

macOS 硬件验收使用包含 321 的清晰文字图片，以及一帧合成的 320×240 H.264 视频。

~~~sh
LOOP_OCR_FIXTURE=/path/to/text.png cargo test --locked -p loop-core vision_reads_local_text -- --ignored --nocapture
ffmpeg -y -v error -f lavfi -i color=c=blue:s=320x240:d=1 -frames:v 1 -c:v libx264 -tune zerolatency -f h264 /tmp/loop-render-test.h264
clang++ -std=c++17 -fobjc-arc tests/native_mirror.mm -framework AppKit -framework AVFoundation -framework Metal -framework CoreVideo -framework CoreMedia -framework QuartzCore -framework VideoToolbox -o /tmp/loop-mirror-check
/tmp/loop-mirror-check /tmp/loop-render-test.h264
~~~

本地推理验收使用两个终端。第一个运行 llama-server，第二个运行测试脚本。脚本使用固定英文输入，分别读取对话流和 Responses 输出。

~~~sh
llama-server -m /path/to/model.gguf -a local -ngl 99 --host 127.0.0.1 --port 8080
bun tests/local_inference.ts
~~~

本次 macOS 验收使用 llama.cpp b13665 和 stories260K.gguf，仅覆盖模型加载及两个 API 的实际生成。硬解测试覆盖首帧与图层尺寸。多设备持续显示的帧率、模型复杂规划质量及真实账号的发布效果需另行实测。
