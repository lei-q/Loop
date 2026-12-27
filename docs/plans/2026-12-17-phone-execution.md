# 手机任务执行与超时 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 让首页浏览、退出直播、搜索与获准点赞不被当成待确认提交，保留明确禁止和敏感操作边界。

**Architecture:** 养号在 YAML 和 Rust Runtime 端区分卡片与互动按钮。直接任务沿 TaskSession、JSON-RPC、引擎守卫、宿主实际坐标逐层核对，使用假手机，不与真实账号互动。

**Tech Stack:** Rust、Tokio、Node、TypeScript、React。

---

### Task 1: 养号选择与执行
- Test: `crates/loop-core/src/runtime/tests.rs`；载入 `skills/phone/xhs/warmup.yaml`，固定概率，构造长点赞描述，断言 `assert!(matches!(out, Outcome::Done { .. }))` 且没有误点。
- Run: `cargo test -p loop-core warmup`，先观察拒绝，再修改 `skills/phone/xhs/warmup.yaml`、`crates/loop-core/src/runtime/mod.rs`，只让明确启用的笔记点赞走授权，误命中跳过，搜索按实际能力描述。
- 重跑，核对无关注或评论，回归既有信任策略。

### Task 2: 直接派单
- Test: `crates/loop-core/src/engine_host.rs`、`engine/src/governance/guard.test.ts`；用 `allow: ["点赞"]` 和空授权对照，断言仅前者能点点赞，错位不能点发送。
- Run: `cargo test -p loop-core engine_host`，`cd engine && node --test src/governance/guard.test.ts`，先红后绿。
- Modify: `src-tauri/src/phone_task_cmds.rs`、`crates/loop-core/src/{engine_host,gateway}.rs`、`engine/scripts/host/engine.ts`、`engine/src/{execution/loop,governance/guard}.ts`。使用已有 allow 字段，按目标和来源限制，不下放通配符。同步 `agent/src/chat.ts` 和 `src/loop/pages/Chat.tsx` 提示。

### Task 3: 超时
- Test: `crates/loop-core/src/engine_host.rs`，用假 stdio 模拟停滞与进展，断言错误能定位阶段。
- Run: `cargo test -p loop-core engine_host`，先复现总时限报错，再区分任务进度和停滞，保留上界及停止路径。
- 运行相关包检查、`git diff --check`，不提交、不推送、不发布。
