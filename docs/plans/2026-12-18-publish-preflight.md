# 发帖前检查 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在创建任何任务前逐账号展示阻断原因和待人工核对项。

**Architecture:** Rust 共享本地校验，桌面宿主按设备只读采样，提交时重新检查目标及问题。空间 SDK 暴露检查结果，弹窗绑定本次稿件和账号快照，失败后可复检。

**Tech Stack:** Rust、Tauri、ADB、TypeScript、React。

---

### Task 1: 只读校验
- `crates/loop-core/src/social.rs`：增加内存库测试，执行 `cargo test -p loop-core --lib social::`。检查暂停、重复、过期绑定及无写入；预检与事务复用相同规则。
- `src-tauri/src/publish_check.rs`、`src-tauri/src/{phone_task_cmds,lib}.rs`：先用固定样本验证不可用设备、媒体权限和登录提示，再接入 `loop_check_post`，发布时复查。运行 `cargo test -p echo-hand --lib publish_check`。

### Task 2: 空间确认流程
- `spaces/sdk.ts`、`src/loop/{api.ts,SpaceHost.tsx,mock.ts}` 暴露 `publish.check(post)`；`spaces/broadcast/index.tsx` 和 `style.css` 在已有确认弹窗中展示每个账号的阻断和待核项，阻断不可提交，人工核验需明确勾选。
- 更新 `spaces/README.md`，执行 `pnpm build`，用 `?mock` 验证阻断、重试及确认按钮。只使用模拟投递，不向真实平台提交。
