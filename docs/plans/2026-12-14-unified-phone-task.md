# PhoneTask 单一手机执行内核 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 普通用户只选一次手机模型；对话只发任务；手机决策归 engine，设备和任务生命周期留在宿主。

**Architecture:** 设置复用通用模型编辑器，桌面确认后由宿主生成运行时路由。PhoneTask 关联对话和设备，统一派发及回写，保留旧数据库和已配对客户端的线名。生产切换以真实配对评测、人工控制和技能回归为门槛，不因改名或隐藏设置视为完成。

**Tech Stack:** Tauri/Rust、React、TypeScript、pi-ai、JSON-RPC。

---

### Task 1: 手机模型和对话解耦

修改 `crates/loop-core/src/settings.rs`、`agent/src/router.ts`、`agent/src/errand.ts`、`src-tauri/src/{settings_cmds,phone_engine_settings}.rs`、`src/loop/{api,mock}.ts`、`src/loop/pages/settings/General.tsx` 和 `src/loop/ui/ModelSheet.tsx`。引擎协议适配在 `engine/src/models/{config,pi-client}.ts`。

1. 用临时配置覆盖 `models.phone ?? models.explore`、独立 locate 覆盖、原有 JSON 和旧托管选择；验证不同 harness 时手机路由一致。先运行 `cargo test -p loop-core settings` 和 `pnpm --dir agent test`，新行为应先失败。
2. 用 `phone` 做统一用途；旧 `explore` 做迁移输入。协议按模型选择，不让对话 harness 决定手机动作。已有独立文件明确显示来源；目标变化重新授权，不伪造同意。普通设置不再放两个执行模型表单。
3. 使用本地假端点验证两种协议、价格和截图授权，运行 `pnpm --dir engine test`、`pnpm build`，要求通过；用 `/?mock` 验证手机模型、保存、取消及兼容状态。

### Task 2: 执行与任务管理

修改 `crates/loop-core/src/engine_host.rs`、`src-tauri/src/errand_cmds.rs`、`engine/scripts/host/engine.ts`，协议变化同步 `engine/src/shared/protocol.ts` 及两端测试。

1. `cargo test -p loop-core engine_host` 先覆盖未指定 app、停止、结果与事件；假设备验证观察、动作、拒绝及回写。用真实引擎接本地假模型，不向外发送画面。
2. 以 `engine.hello → run.start → run.event → run.finished` 为唯一新内核接口。会话之外保留按设备/账号隔离的经验库；轨迹按运行隔离。检查预算、协助、停止、核验，不将未完成的结果当成功。
3. 运行 `cargo test -p echo-hand --lib`、`pnpm --dir engine run typecheck`、`pnpm --dir engine test`。按 `engine/eval-dev/m1/正式评测规程.md` 用用户指定的测试机、外发授权和费用上限做对照；未达到原有门槛不切默认。

### Task 3: 收敛入口

修改 `crates/loop-core/src/{lib,errand}.rs`、`src-tauri/src/errand_cmds.rs` 与关联调用、`src/loop/api.ts`。梳理 `crates/loop-core/src/{orchestrator,runtime}/mod.rs`、`crates/loopd/src/{main,eval}.rs`、`src-tauri/src/phone_tools.rs`。

1. 将任务实体和模块改为 PhoneTask / phone_task；保留旧表名、事件、命令和历史卡片兼容。先跑 `cargo check --workspace` 找遗漏，再跑 `cargo test -p loop-core`。
2. 确定性流程需要保留原有条件、恢复、草稿、提交确认和预算语义；直接工具、定时和 CLI 也须验收。只有通过对照和回归后才能撤销兼容执行器；附件兼容未完成前保留对应对话路径。
3. 最后按用户四项依次核对：harness 依赖、执行/核验/学习路径、PhoneTask 实体及旧数据、所有其他执行入口。检查 `git diff --check`。未完成项单列，不以静态扫描替代运行证据。

各阶段为独立审阅点；未授权不提交、推送或发版。
