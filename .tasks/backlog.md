# Backlog（顺手发现、本任务不修的问题）

- Rust 全量格式检查当前失败：`cargo fmt --all -- --check` 报告 `crates/loop-core/src/engine_host.rs` 等既有格式差异。该问题不属于 T-009 的 UI 范围，本任务不修改 Rust 文件；后续应单独建立 Rust 格式化任务处理。
