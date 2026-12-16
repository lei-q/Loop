# Rust / axum 模块边界速查

Rust 的可见性规则本身就是最强的边界工具，先用它，再用工具兜底。

## 布局（推荐 workspace，crate = 模块）
```
Cargo.toml                 ← [workspace]
crates/
 ├─ app/                   ← bin：组装根（axum Router、配置、DI），依赖各业务 crate
 ├─ shared/                ← 极小的技术共享（错误类型、配置、id）
 ├─ orders/                ← 业务 crate：src/lib.rs 只 pub 窄接口
 │    └─ src/{lib.rs, domain.rs, service.rs, repo.rs, http.rs}
 ├─ payments/  payments_api/  ← 需要被依赖的能力拆出 *_api crate（trait + DTO），实现 crate 不被直接依赖
 └─ arch/                  ← 架构测试 crate（见下）
```
单 crate 项目：`src/<module>/mod.rs`，内部一律 `pub(crate)`，对外只在 `mod.rs` 里 `pub use` 窄接口。

## 跨模块
- 依赖 `*_api` crate 的 trait，实现由 app 注入（`Arc<dyn Trait>` 或泛型）
- 异步解耦：tokio channel / 事件；事件类型放 api crate
- 禁止：为了编译通过把 `pub(crate)` 改成 `pub`；crate 间循环（cargo 本身禁止，出现时说明拆分方向错了）

## 工具（强制边界）
- **架构测试**：`assets/rust-axum/architecture_test.rs`（`cargo metadata` 校验 workspace 依赖方向白名单；`KNOWN_VIOLATIONS` 冻结存量）
- `cargo clippy -D warnings`、`cargo fmt --check`（verify.sh 自动运行）
- `cargo-deny` 管外部依赖（许可证、禁用 crate、重复版本），新增依赖需任务单批准
- 单 crate 内部边界靠 `pub(crate)` + 代码评审；需要机械检查可加 `cargo-modules` 画依赖图

## 数据与错误
- handler 只做提取与转发（Extractor → service → IntoResponse）；业务不依赖 axum 类型
- sqlx 迁移只增不改；金额整数最小单位或 rust_decimal；错误用 thiserror 分层，禁止裸 unwrap

## 反模式
一个 `lib.rs` 超大且全部 `pub` · `utils` crate 被所有人依赖 · AppState 里塞所有东西并传给每个模块 · 用 `#[allow(...)]` 压 clippy
