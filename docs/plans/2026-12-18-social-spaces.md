# 多平台账号与发帖空间 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 账号按手机、平台和名称区分，可信团队交付一个目录即可构建出新空间。

**Architecture:** 共享平台清单，Rust 宿主负责校验、按手机串行执行任务，React 空间只依赖版本化接口。Vite 自动发现空间，旧运营页和小红书专用流程保留。

**Tech Stack:** Rust、SQLite、Tauri、React、TypeScript、Vite。

---

### Task 1: 账号
- 在 `crates/loop-core/src/manage.rs` 写同机同名跨平台、移除与恢复测试。运行 `cargo test -p loop-core --lib platform_identity`，先观察方法缺失，再验证通过。
- 改 `crates/loop-core/src/devices.rs`、`manage.rs`：旧入口委托 `self.add_platform_account(serial, region, handle, "xhs")`；恢复和去重同时比较 `phone_id, platform, handle`。
- 改 `src-tauri/src/{dispatch,loop_cmds}.rs`、`src/loop/api.ts` 传可选 platform；非 xhs 不建默认任务。在 `src/loop/ui/AddSheets.tsx` 和 `src/loop/pages/FirstRun.tsx` 共用平台选择器，旧流程排除非 xhs。

### Task 2: 空间协议
- 新建 `spaces/sdk.ts` 与 `spaces/broadcast/{space.json,index.tsx}`。在 `vite.config.ts` 校验协议、目录名与入口；在 `src/loop/LoopApp.tsx` 用 `import.meta.glob` 合并目录与延迟加载页面，保留旧商店开关。
- 用缺入口和协议号错误的样例验证构建拒绝；用独立样例验证无需改注册表即可打包。

### Task 3: 一键发帖
- 在 `crates/loop-core/src/social.rs` 用内存库验证空正文、重复目标、停用账号及包名路由，运行 `cargo test -p loop-core --lib social`。
- 在 `src-tauri/src/phone_task_cmds.rs` 复用现有手机任务、对话和设备锁，按手机分组，逐账号返回状态；在 `src/loop/mock.ts` 提供不外发的演示。
- 空间按账号展示结果，明确确认范围，避免重复发送。`pnpm build` 检查编译，浏览器验证选择、提交、移除及重装。`spaces/README.md` 记录协议、接入和验收。未经授权不提交、不发真实帖子。
