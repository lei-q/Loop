# 进化研究 worker（P4）实现记录

> 依据：规格卡 `doc/research/hermes-agent/background-review-and-research-worker.md`。目标：在本土化的记忆层、技能层之上，补上「失败运行 → 根因/补丁/提案」的研究 worker 与空闲调度。

## 已实现

| 部分 | 状态 | 落点 |
|---|---|---|
| 研究摘要（带预算） | 完成 | `engine/src/evolution/research/digest.ts`：`buildResearchDigest` 汇总任务、app 与页面序列、结果/自报/失败标签、步骤 ✓/✗/守卫拦截、协助请求、完成说明；默认 20 步 / 3600 字预算，超限截断并标注；可附带 800 字背景（现有技能列表） |
| 研究 worker | 完成 | `engine/src/evolution/research/research.ts`：`researchRun` 调低频角色（evolution，缺省回落 learning）产出 `{summary, rootCause:{layer,detail}, skillPatch, proposal}`；`parseResearch` 校验层级（task/app/page/perception/execution/judge/environment/guard/capability/none）、提案类型（relax_rule/training_data/builtin_skill）与补丁字段；技能补丁经 `SkillManager.apply(patch, actor=agent)`；提案写入 `ProposalQueue` 并存盘；`dryRun` 只返回结论不落盘；模型失败/解析失败不抛异常 |
| 未研究失败运行扫描 | 完成 | `unprocessedFailedRuns`：只列 `outcome=fail`、未进台账、非 revalidation/submission、已有 `RunFinished` 的运行；台账用 `ProcessedLedger`（`evolution/research-processed.json`）按 runId 幂等 |
| 引擎接线（运行后） | 完成 | `engine/scripts/host/engine.ts`：`learnFromRun` 在反思之后对 `outcome=fail` 的用户运行调 `researchFailure`（按 runId 记台账，跳过 shadow/revalidation） |
| 引擎接线（空闲 RPC） | 完成 | 协议新增 `evolution.research`（`limit`、`dryRun`）与 `evolution.research.reply`；处理器按 `research-state.json` 的 24 小时间隔门控（首次只记时钟），每次最多 10 条，返回 `{ran, dryRun, reason, processed, failed, remaining, results}`；未配置 evolution/learning 角色时明确拒绝 |
| 宿主空闲接入 | 完成 | Rust `engine_host::run_evolution_research`（复用 `ask_engine_once`，120 秒超时）+ 假引擎测试；`src-tauri/src/idle.rs` 空闲 tick 里对每个空闲分区调用（limit 3，dryRun=false），不占空闲学习预算 |

## 验证

- 新增测试：`evolution/research/digest.test.ts`（4）、`evolution/research/research.test.ts`（6）、`scripts/host/engine.test.ts` 新增 `evolution.research` 2 条；`shared/protocol.test.ts` 样本更新（21 条消息）；`crates/loop-core` 新增 `host_asks_the_engine_to_research_failed_runs`。
- `cd engine && pnpm test`：719 通过；`pnpm run typecheck` 通过。
- `cargo test -p loop-core --lib engine_host::tests::`：28 通过（3 ignored）；`cargo clippy -p loop-core -p echo-hand --all-targets --all-features -- -D warnings` 通过。

## 未做 / 后续

- 还没有跨运行失败聚类（按失败标签/app 聚合后再研究）；当前按单次失败运行研究。
- 研究结论没有单独的研究报告落盘（只有提案队列与技能补丁；结论随 `evolution.research` 的 report 返回、以及 `learnFromRun` 内联调用时丢弃）。
- 研究费用未回写账本（返回值带 cost，但调用方尚未记录）。
- LLM 合并 pass 与成功经验研究未做；空闲 tick 每次仍会多起一个短生命周期引擎进程（可后续合并为一个 idle 请求）。

## 端侧补齐（2026-12-17）

- **研究费用回写账本**：`evolution.research` 应答新增 `cost` 与每条结果的 `model`；宿主 `src-tauri/src/idle.rs` 的 `record_research_cost` 按设置汇率把费用记入 ledger（cap `evolution_research`，`billing::cap_label` 增加「失败研究」）。
- **跨运行失败聚类**：`engine/src/evolution/research/clusters.ts` 的 `clusterFailedRuns` 按「app + 失败标签」归簇，`clusterContext` 给研究摘要加「同类失败共 N 次」背景；`evolution.research` 应答带 `clusters`。
- **空闲 tick 合并引擎进程**：`crates/loop-core/src/engine_host.rs` 的 `run_idle_housekeeping` 用一个短生命周期引擎进程依次完成 curator、失败研究、复验队列与进化周期（`feedback.evolution` 请求在这里写入引擎私有 outbox）；`src-tauri/src/idle.rs` 改用它，不再每件事各起一个进程。
- **curator LLM 合并 pass**：见 `skill-lifecycle-p3.md` 端侧补齐。
