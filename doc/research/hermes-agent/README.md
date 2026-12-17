# Hermes Agent 机制调研（P0 规格卡）

调研对象：`NousResearch/hermes-agent`，tag `v1.0.5`（tag 对象 `3e1b7cdd6070f1f74bc3d054edee666d1527e9cb`），许可证 MIT（`LICENSE`）。源码解压在仓库外的临时目录 `/tmp/hermes-src-v1.0.5`，不入库；本目录只保留读源码得出的机制规格。

标记约定：

- **【源码】**：直接看到的行为，后面跟 `文件:行号`。
- **【设计】**：给 Loop 本土化用的提议，不是 Hermes 原文。

## 四份规格卡

| 卡 | 覆盖的 Hermes 子系统 | 对 Loop 的落点 |
|---|---|---|
| [memory-and-session-search.md](memory-and-session-search.md) | 记忆文件与工具、记忆注入、后台记忆复盘、会话检索（FTS5） | 新建 `engine/src/memory/`；运行后反思写记忆；检索历史运行摘要 |
| [skill-lifecycle-and-curator.md](skill-lifecycle-and-curator.md) | `skill_manage` 技能增删改、使用统计、生命周期、后台 curator | 补 `engine/src/skills/` 的技能生命周期 + 固化；curator 挂空闲窗口 |
| [background-review-and-research-worker.md](background-review-and-research-worker.md) | 每轮结束后的分叉复盘（token 预算、工具白名单、提示词结构）、curator 的 LLM 合并 pass | `engine/src/evolution/` 新增反思/研究 worker；接提案队列 |
| [agent-loop-resilience.md](agent-loop-resilience.md) | 上下文压缩（摘要中段、保护首尾、裁剪工具输出）、prompt 缓存（稳定前缀/缓存时钟/路由学习）、错误分类与重试回退 | `engine/src/models/` + `engine/src/execution/loop.ts` 的观察历史与提示词组装 |

## 读过的 Hermes 文件（只读，不搬代码）

- 记忆与会话检索：`tools/memory_tool.py`、`tools/memory_tool_store.py`、`agent/memory_manager.py`、`agent/memory_context.py`、`agent/memory_provider.py`、`agent/memory_manager_tools.py`、`tools/session_search_tool.py`、`agent/system_prompt.py`（`_memory_parts`）、`agent/turn_finalizer.py`（`_mirror_turn_to_memory`）、`run_agent.py`（`_spawn_background_review`）
- 技能与 curator：`tools/skill_manager_tool.py`、`tools/skill_manager_guards.py`、`tools/skill_manager_batch.py`、`tools/skill_manager_scan.py`、`tools/skill_usage.py`、`tools/skill_ledger.py`、`tools/skill_provenance.py`、`agent/curator.py`、`agent/curator_backup.py`
- 后台复盘：`agent/background_review.py`、`agent/review_idle_queue.py`
- 健壮性：`agent/context_compressor.py`（及 `context_compressor_*`、`micro_compaction.py`）、`agent/prompt_cache_boundary.py`、`agent/prompt_cache_clock.py`、`agent/prompt_cache_routes.py`、`agent/prompt_cache_scope.py`、`agent/error_classifier.py`、`agent/retry_utils.py`、`agent/fallback_cooldown.py`

## 给 P1 的直接输入

P1 任务单见 [docs/plans/idle-revalidation-p1.md](../../../docs/plans/idle-revalidation-p1.md)。核对结论：空闲复验的引擎侧已经基本齐全（`IdleRevalidation`、复验队列 RPC、`origin="revalidation"` 运行入口、只读停在提交点），Rust 宿主侧完全没有接入（全仓 `crates/`、`src-tauri/` 搜 `revalidation` 为空）。P1 的重点在宿主侧闭环。
