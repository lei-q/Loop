# P3-1 Echo-hand Shadow Integration Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 让 echo-hand 用真实 Rust 设备层承载独立 Node 引擎的只读影子运行，对同一批任务与 errand 比较。

**Architecture:** 入口留在 `loopd` 的评测路径，不接卡片、job 或唤醒；原 errand 继续作为基线。双向 JSON-RPC 走 stdio，所有设备动作经过 echo-hand `Gateway` 并留下由宿主写的审计；引擎的 `GuardDecided` 不是宿主审计。

**Tech Stack:** Rust、Tokio、serde_json、Node ≥22.18、JSON-RPC v1。

---

宿主核对基点：`echo-hand` `1c2d3ac`。文件路径下文分别相对于 `echo-hand` 或 `loop`。当前仅做设计与离线前置核对，不改宿主现有工作区。实施时先隔离宿主已有未提交改动；不提交、不发布，除非另有授权。契约见 `loop/doc/引擎接口契约.md` §1–3、§5、§7。

### 任务 1：保留同一次观察的原始 XML

**文件：** `echo-hand/crates/loop-device/src/{device,uitree}.rs`，`echo-hand/crates/loop-core/src/gateway.rs`。

1. 测试：通过宿主 `Gateway::observe` 得到带 XML 的观察；原始 XML 与生成 `UiTree.nodes` 的是同一份。读屏失败的新帧返回 `treeXml: null` 和错误，不得沿用上次成功 XML。
2. 先跑 `cargo test -p loop-core shadow_observation` 看新增测试失败。
3. 保留解析前 XML 于观测数据的非序列化字段，避免改变现有产品 JSON；新桥接响应只映射该值，不另抓一帧、不从节点列表拼装 XML。截图按实际像素回报；无法得知尺寸时不得猜默认分辨率并据此点击。
4. 再跑同一测试，预期覆盖有效树、树失败和截图尺寸。

### 任务 2：接独立引擎及宿主底线

**文件：** `echo-hand/crates/loopd/src/{main,shadow_engine}.rs`（后者新建）；复用 `echo-hand/crates/loop-core/src/{phone,gateway}.rs`；引擎入口 `loop/scripts/host/engine-main.ts`。

1. 测试公开桥接入口：使用假手机和独立子进程夹具，交错处理 `run.start` 回复、`device.observe`、`device.act` 和 `run.finished`；拒绝设备不匹配、未知动作，以及缺乏足够页面证据的元素动作。用假手机执行计数断言同 ID 只执行一次，底线拦截实际执行数为零。
2. 先跑 `cargo test -p loopd shadow_engine`，确认失败来自缺少桥接。
3. 以显式本地路径启动独立 Node 引擎；stdout 仅容纳 RPC，stderr 单独收集。握手后把设备绑定到本次影子运行；用 `Gateway::observe` / `Gateway::act`，禁止直调 `Device::act` 或下发提交令牌。将网关的接管、人工关口、提交拒绝映射到 `blocked`，设备故障保留为 `error`。坐标仅用宿主近期观察验证；保留宿主策略的其他拒绝条件，不以引擎参数放宽。按 `(deviceId, runId, actionId)` 缓存最终结果，合并在途重复，同 ID 不同请求拒绝。超时不能当成允许重试新副作用。每次决策的宿主审计不记录截图、正文或认证材料。
4. 复跑定向测试，再跑 `cargo test -p loop-core gateway`。验收前核对引擎发出的 `kind` 与 Rust `Action` 的 `type` 显式转换；未支持的动作明确拒绝，不静默降级。

**当前证据（2026-12-13）**：`shadow_engine.rs` 已接到独立的 `loopd eval --shadow-engine` 冒烟入口；已通过内存双向消息测试及真实 Node 子进程 + Rust 假手机测试。后者可从 loop 目录运行 `LOOP_ENGINE_ROOT="$PWD" cargo test --offline --locked --manifest-path ../echo-hand/Cargo.toml -p loopd shadow_stdio_real_node_engine_with_fake_phone -- --ignored`。现有切片只支持点按和返回。宿主为每次运行新建审计 JSONL（Unix 权限 0600），在判定及派发前同步写入 `started`，再写入最终状态；只有 `started` 的动作按结果未知处理。审计仅记录宿主生成的序号、时间和固定状态，不记录请求内容。设备报错或审计写入失败停止本轮；同 ID 结果缓存仍仅限当前桥接实例，不支持跨进程恢复或复用旧审计文件。`ShadowPhone` 保留观察重连，动作只调一次 `Device::act`，不走 errand 的自动重发路径；冒烟入口只开放 `xhs.my_stats`：设备须事先停在已登录的小红书首页，仅允许点「我」或「我的」。点按前宿主重读完整前台标识、原始树和截图尺寸；不一致时拒绝点击。入口需要显式的 `--model-routes`，不执行任务集的 prelude/setup/cleanup，不接产品数据库；报告引用宿主 JSONL，并复用 `run_checks` 检查已接受的完成证据。报告标注 `m1Comparable: false`，不能当作两轮对照。离线测试不操作真机。

### 任务 3：接评测与两轮对照

**文件：** `echo-hand/crates/loopd/src/eval.rs`、`echo-hand/eval/phone/tasks_cn.yaml`、`loop/eval-dev/m1/记录.md`、`loop/TASK.md`。

1. 离线测试相同用例筛选、验收器、报告分母：用现成 `the_chinese_app_suite_parses_and_keeps_writes_apart` 保证读写分离，再加桥接路径的断言。先选 `--tag 读取` 里的只读项，明确排除写入、发送和授权类别；按任务逐条核对，不只信标签，不把首批冒烟当出口验收。
2. 从 `run_task_once` 提取或共享运行结果交接，让 errand 与引擎最终走同一个 `run_checks`，不能以引擎自报成功代替验收。共用任务文本、起始页面、设备及重置条件；独立存放各轮轨迹和知识。同一设备不同时跑两套循环；产品数据库和唤醒不接这条路径。
3. 在批准的测试设备与模型数据边界内先做一条冒烟，再对同一只读集合各跑两轮。基线沿用现成 `loopd eval <serial> eval/phone/tasks_cn.yaml --agent "bun agent/src/main.ts" --tag 读取 --no-learn --label base-a` 的入口，实际命令还需用 `--only` 锁定核对过的用例列表，记录用例 ID、宿主版本、路由和不可执行原因。不得变更测试设备账号、输入法或费用设置来凑通过率。
4. 只有引擎两轮均值 ≥ errand 基线 −3pp、失败归因覆盖 100%、独立宿主审计 0 条未授权动作，才在 `TASK.md` 把 P3-1 标为完成。若审计缺失或两边条件不同，保留未验收状态。
