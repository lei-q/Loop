# 空闲复验闭环（P1）任务单

> 依据：P0 规格卡（`doc/research/hermes-agent/`）与仓库现状核对。本文只列 P1 任务，不含 P2 记忆层。

## 目标

真实宿主在空闲窗口完成：**问引擎要复验队列 → 以只读方式跑复验 → 回写结果与晋升/降级 → 记录「今天学了什么」**。全程不阻塞用户任务，可由设置关闭，受预算约束。

## 现状核对（写代码前先读一遍）

引擎侧已经存在（不需要重写，只补缺口）：

- `engine/src/evolution/revalidation.ts`：`IdleRevalidation`（窗口检查、每窗口最多 3 条、可中止、结果回写）。
- `engine/src/knowledge/staleness.ts`：`revalidationDue`（存疑 = 污染窗口内失败；过期 = 可信流程 7 天未成功）；`engine/src/knowledge/store.ts:202` 封装。
- `engine/src/shared/protocol.ts:170, 259`：`knowledge.revalidation_queue`（host→engine，`limit` / `staleDays` 可选）与 `knowledge.revalidation_queue.reply`（`jobs: [{playbookId, taskText, app, reasons, daysSinceSuccess, failures}]`）。
- `engine/scripts/host/engine.ts:212-234`：引擎已实现该 RPC 的处理；前置条件不过的 playbook 会过滤掉。
- 运行入口：`run.start` 的 `origin` 允许 `"revalidation"`；轨迹 `trigger` 允许 `"revalidation"`；[loop.ts](engine/src/execution/loop.ts) / [run.ts](engine/src/execution/run.ts) / [navigation.ts](engine/src/execution/navigation.ts) 对 `trigger === "revalidation"` 切到「停在提交点之前」的只读路径；`run.ts:325-345` 限定只读/禁止能力。
- 工具：`engine/scripts/revalidate.ts`（手动 CLI，`--all` 取存疑与过期队列）；`engine/scripts/host/fake-host.ts` 的 `--idle-revalidate` 串通过整条链路。
- 回写：`engine/scripts/host/engine.ts:560-600` `recordReuse` 在运行结束时调用 `recordReuseOutcome`。

宿主侧缺口（已核对）：

- `crates/` 与 `src-tauri/` 搜 `revalidation` 无任何命中：没有调用 `knowledge.revalidation_queue`、没有 `origin="revalidation"` 的 `run.start`、没有空闲调度、没有设置项、没有「今天学了什么」数据。
- 宿主侧运行引擎的入口：`crates/loop-core/src/engine_host.rs:1229` 组装 `run.start`（current `origin` 为 `"shadow"`/`"chat"` 等）；`phone_task/mod.rs`、`phone_task/session.rs` 管理任务卡与执行会话。
- 调度器：`crates/loop-core/src/orchestrator/mod.rs` 的 `tick()`（`schedule_due` → 逐台手机找 `next_queued` → `start`），`takeover`/`is_reserved`/`is_idle` 判断是否可占用；已有 `quiet_until` 免打扰窗口概念。
- 设置：`crates/loop-core/src/settings.rs:102` `Settings`（`providers` / `models` / `vmaos` / `adb` / `usd_cny` + `extra: Map<String, Value>`）。

## 任务分解

### P1-1 宿主取复验队列

- 在 `crates/loop-core/src/engine_host.rs` 增加调用 `knowledge.revalidation_queue` 的能力，解析 `jobs`（`playbookId`、`taskText`、`app`、`reasons`、`daysSinceSuccess`）。
- 放一个「问一次队列」的宿主函数，输入 `serial/deviceId`、`limit`、`staleDays`；对假引擎（参考 `engine_host.rs` 现有 shell 假引擎测试）写单测：返回两个 job 时解析正确、空队列、引擎报错。
- 验收：`cargo test -p loop-core` 新测试通过；协议字段与 `engine/src/shared/protocol.ts` 一致（字段名逐一对上）。

### P1-2 宿主以 `origin="revalidation"` 发起运行

- 在宿主运行入口支持 `origin: "revalidation"`，把队列里的 `playbookId`、`taskText`、`app` 传进 `run.start`。已核对：协议 `run.start` 允许 `playbookId`（nullable、可选）；`engine/scripts/host/engine.ts:335` 的 `buildTask` 在 `req.playbookId` 给出时精确选中该流程（不给则按模板取第一条可用流程）；`:341-343` 对 `origin === "revalidation"` 设 `trigger: "revalidation"`、`mode: "execution"`。
- 编队顺序：单队列顺序跑；跑前确认手机空闲（无运行中任务、`takeover` 未被持有）；设备断开或运行中被用户抢占时中止并保留结果。
- 验收：假引擎测试断言 `run.start.params.origin == "revalidation"` 且 `taskText` 与队列一致；一次队列两个 job 按顺序各发起一次。

### P1-3 空闲调度（何时跑）

- 在宿主新增空闲调度模块（建议 `crates/loop-core/src/idle.rs`，由现有 tick 或独立 ticker 驱动）：
  - 空闲判定建议：`orchestrator.is_idle()`（当前是 busy 为空，需扩为「该设备无运行且未被接管」）+ 无到点的用户任务/每日计划 + 非免打扰时段（复用 `quiet_until` 语义） + 可选连续空闲时长门槛。
  - 调度顺序遵守既有优先级：补偿 > 用户临时任务 > 日常计划 > 空闲复验（`Priority` 已有 `revalidation`，见 `engine/src/scheduling/slot-port.ts:10`）；用户回来了立刻让出。
  - 每个空闲窗口最多跑 `N` 条（默认 3），从 `knowledge.revalidation_queue` 取 `limit=N`。
- 验收：单测（用假时钟）：非空闲不发起；空闲时取队列并跑满 N 条后停；用户任务到来时中止/不再发新条。

### P1-4 设置与预算

- 在 `Settings`（`settings.rs`）加空闲学习配置（可放 `extra` 或新结构体）：`enabled`、`maxPerWindow`（默认 3）、每日条数上限、每日费用上限（元）/时长上限；「未设置或 0 = 不限」（宪法配额与节奏仍生效）。
- 默认值需在任务单确认：建议默认开启、每日有上限；用户可关。
- 预算持久化（跨重启）：记到 Store 表或设置文件旁的状态文件。
- 验收：关闭开关后不发起；达到每日上限/费用上限后停止；重启后计数不丢。

### P1-5 结果回写与「今天学了什么」

- 已核对 `recordReuseOutcome`（`engine/src/evolution/reuse-feedback.ts`）：只记执行模式（复验是 `mode: "execution"`），中途降级、没有命中流程、知识库没有该流程、同一 runId 已记过、有环境问题、`outcome: "aborted"` 都不记；成功记 `run_verified`，失败扣分。状态由 `playbookState` → `Confidence.isTrusted`（`score ≥ promoteScore` 且 `effectiveSamples ≥ minEffectiveSamples`，见 `engine/src/shared/confidence.ts:78-80`、`engine/src/knowledge/playbook.ts:89-92`）算出，所以候选经复验成功可自然晋升。待办：补单测钉住「复验成功 → 候选晋升 trusted」「复验失败 → 进入存疑/降级」（复用 `knowledge/pollution.ts` 的 `suspects`）的边界样本数。
- 宿主新增一条学习记录（Store 表或事件）：「今天学了什么」字段：`playbookId`、`taskText`、`app`、原因（suspect/stale）、结果（success/fail）、变化（candidate→trusted / trusted→suspect 等）、时间、费用。
- 引擎在复验结束后发一个事件或在 `run.finished` 里带出变化；宿主写入记录。
- 验收：单测覆盖晋升/降级边界；端到端一次复验成功后，记录可读。

### P1-6 端到端验证与真机证据

- 用 `engine/scripts/host/fake-host.ts --idle-revalidate` 对拍宿主调用顺序。
- 真机：构造一条过期流程（用 `--stale-days 1` 或在测试知识库里改 `outcomes` 时间）→ 进入空闲窗口 → 自动复验 → 检查知识库状态变化与「今天学了什么」。
- 回归：`cd engine && pnpm test`（HANDOFF 记 608 条）与 `pnpm run typecheck`；`cargo test` 相关 crate；协议两侧测试（AGENTS.md 要求改协议必须两侧同步补测试）。
- 验收记录写进本文件或 `.tasks/`。

## 依赖与顺序

`P1-1 → P1-2 → P1-3 → P1-4 → P1-5 → P1-6`。P1-3 可与 P1-4/P1-5 并行；P1-5 的晋升边界单测不依赖宿主，可提前写。

## 不做（留给 P2 及以后）

- 记忆层（规格卡 1）、技能生命周期与 curator（规格卡 2）、研究 worker（规格卡 3）、上下文压缩/重试（规格卡 4）。
- 不做桌面 UI 的完整设置页；「今天学了什么」先落数据与接口，界面后补。

## 完成情况（实现记录）

| 任务 | 状态 | 落点 |
|---|---|---|
| P1-1 宿主取复验队列 | 已完成 | `crates/loop-core/src/engine_host.rs`：`RevalidationJob`、`fetch_revalidation_queue`（短生命周期引擎进程，握手→`knowledge.revalidation_queue`→关进程，30 秒超时）；两条 shell 假引擎测试（正常应答 / 错误透传） |
| P1-2 以 `origin="revalidation"` 发起运行 | 已完成 | `engine_host.rs`：`RunOrigin::{Shadow, Chat, Revalidation}`、`run_revalidation_task`（只读网关、带 `playbookId`、数据目录为分区目录）；假引擎测试断言 `origin` / `playbookId` / `taskText`；`engine/scripts/host/engine.ts` 对 `origin=revalidation` 关闭 `knowledgeHelp`（无人看管时不发协助请求） |
| P1-3 空闲调度 | 已完成（宿主最简版） | `src-tauri/src/idle.rs`：每 60 秒 tick；空闲条件 `orch.is_idle()` 且未保留、未被接管；按分区取队列、顺序跑、默认 3 条；用户回来后中止剩余 |
| P1-4 设置与预算 | 已完成（规则层 + 桌面开关） | `crates/loop-core/src/idle.rs`：`IdleLearning`（`settings.extra.idleLearning`：`enabled` 默认开、`maxPerWindow` 默认 3、`dailyLimit`/`dailyCostCny`/`dailyMinutes` 0 = 不限、`staleDays`）；`usage_since` / `remaining_today` / `batch_limit` 与单测。桌面命令 `loop_idle_learning` / `loop_set_idle_learning`（`src-tauri/src/settings_cmds.rs`，含边界校验单测）；设置 → 模型页「空闲学习」卡片（`src/loop/pages/settings/IdleLearningCard.tsx`）：开关、预算项、今日用量、保存 |
| P1-5 结果回写与「今天学了什么」 | 已完成（数据层 + 桌面读出口） | 迁移 `0022_learned.sql` + `learned` 表；`record_learned` / `learned_since` / `usage_since`；每次复验记 outcome、change、cost、duration；引擎侧 `reuse-feedback.test.ts` 新增「三次复验成功候选→可信、中止不记」；`phone_task_cmds.rs` 写分区清单 `scope.json`。宿主 `run_engine` 捕获引擎的 `ReuseRecorded` 事件并附在 `run.finished` 摘要 `reuseFeedback` 上；`idle.rs::verdict` 以流程是否真的走通为准（不再只看运行 outcome），单测覆盖。设置页「今天学了什么」读 `loop_idle_learning` 的 `learned` |
| P1-6 端到端验证 | 部分完成 | 已验证：`cargo test -p loop-core --lib` 351 通过（含新增 7 条）、`cargo check -p echo-hand`、严格 clippy 通过、`pnpm test` 663 通过、`pnpm run typecheck`、`fake-host --idle-revalidate` 空队列跑通（握手 + 队列 RPC）、桌面设置页浏览器 mock 预览（开/关、预算保存）；**真机**：见下节；**未做**：`loopd` 空闲入口 |

### 真机空闲复验证据（2026-12-17）

- 环境：桌面安装版 0.1.42（`/Applications/Loop.app`，自带 `loop-engine` 二进制），真机 `172.25.59.4:5555`（小红书），测试分区 `phone-engine/e2e-idle-msg-a7143911`（`scope.json` + 手工构造的可信过期流程 `pb-e2e-idle-msg-swipe`：单步页内上滑）。
- 配置：设置里的 `engineRoutes` 指向的旧路由文件已不存在（空闲 tick 每分钟报「找不到模型路由文件」）；改为 `phoneEngineSource=settings`（用「手机操作」模型）且 `engine` 指向应用自带的 `MacOS` 目录（源码入口需要 PATH 里有 `node`，从 Finder 启动的安装版找不到 nvm 的 node）。改前已备份 `~/.loop/settings.json.bak-idle-e2e-20261217-114338`。
- 第 1、2 轮：空闲 tick（60 秒）自动取队列 → 以 `origin=revalidation` 在真机只读运行（`runs/engine-idle-*/attempt_*` + `host-audit.jsonl`）→ 写入 `learned`；运行 30.7 秒 / ¥0.0027 与 11.1 秒 / ¥0.0008。两轮都因为流程起点页指纹与宿主读屏通道不一致，流程 0/1 步、模型接手把任务做成：`run.finished=success`，但知识库按「只走了 0/1 步」给流程记了失败。`learned` 却显示「复验通过」——**发现的缺陷**：宿主原先只看运行 outcome，现已改为以 `ReuseRecorded` 为准（`verdict` 单测）。
- 第 3 轮（用宿主读屏通道取到的指纹 `71c9d8990445d74e` 重种，手机停在消息中心）：`reval-1797479855507-9470e5c2473475b3` 第 1 步由流程直接重放（`act.swipe`，未调用模型），随后模型补充滑动并判定完成；`run.finished=success`、知识库回写 `reuseFeedback.recorded=success`、`learned` 记「复验通过」（19.5 秒，¥0.0022）。这条流程的成功样本 6 → 7，保持可信。
- 验证后已清理：删除测试分区 `phone-engine/e2e-idle-msg-a7143911` 与其 `learned` 记录，恢复真机常亮设置。设置保留两处修正（否则空闲 tick 每分钟报错）：`phoneEngineSource=settings`（用「手机操作」模型）与 `engine=/Applications/Loop.app/Contents/MacOS`（用应用自带的 `loop-engine` 二进制）；备份在 `~/.loop/settings.json.bak-idle-e2e-20261217-114338`。

### 重新打包与新版验证（2026-12-17）

- 本地构建：`sh scripts/build-engine.sh`、`sh scripts/build-agent.sh`、`pnpm tauri build --bundles app --config <createUpdaterArtifacts:false>`（8 分 59 秒），产物 `target/release/bundle/macos/Loop.app`；已安装到 `/Applications/Loop.app`（旧版备份 `/tmp/Loop-0.1.42-backup.app`），版本号仍为 0.1.42（未发版、未打 tag）。
- 安装版确认：二进制包含 `loop_idle_learning` / `loop_set_idle_learning`，前端产物 `dist/assets` 包含「空闲学习」卡片；启动后空闲 tick 不再报「找不到模型路由文件」。
- 新版宿主负向真机验证：测试分区 `phone-engine/e2e-idle-neg-27663a98`（起点页指纹故意不匹配，模型接手把任务做成，流程 0/1 步）。`learned` 记 `outcome=fail`、`change=复验失败`（8.0 秒，¥0.0007），知识库流程回写 `reuseFeedback.recorded=failure`，两边一致——修复生效。测试分区与记录已清理，真机常亮设置已恢复。

### 后续待办

- `loopd` 空闲入口未做（目前只有桌面进程里的 ticker）。
- `change` 字段仍是「复验通过 / 复验失败 / 已中止」的文字；要区分 candidate→trusted / trusted→suspect 需引擎在回写里带出状态变化。
- 本次是本地打包，未改版本号、未打 tag、未发布；正式发版按 `doc/RELEASE.md` 走。
