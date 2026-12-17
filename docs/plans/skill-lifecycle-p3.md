# 技能生命周期与 curator（P3）实现记录

> 依据：规格卡 `doc/research/hermes-agent/skill-lifecycle-and-curator.md`。目标：在 Loop 引擎里本土化技能的说明层、管理操作、使用统计、生命周期、账本回滚、固化与 curator。

## 已实现

| 部分 | 状态 | 落点 |
|---|---|---|
| 技能内容格式 | 完成 | `engine/src/skills/content.ts`：`SkillContent`（name / description / app / notes + steps），白名单原语（`ALLOWED_SKILL_PRIMITIVES`）、步骤数/长度/app/路径校验；兼容旧内置的步骤数组格式 |
| 技能管理操作 | 完成 | `engine/src/skills/manager.ts`：`SkillManager` 原子批处理 `create / patch / edit / pin / archive / delete / write_file / remove_file`（上限 20 个操作）；`patch` 只在 notes 正文里匹配一次；`delete` 仅 `maintainer`；置顶技能不能归档；支持文件只允许 `references/…` 与 `templates/…` |
| 审计账本与回滚 | 完成 | `.ledger.jsonl` 每次变更记录前后快照 blob 哈希（`.blobs/`）；`rollback(seq)` 恢复变更前状态（`before=null` 撤销 create）；`.archive/<id>-<时间戳>/` 归档可恢复 |
| 使用统计与生命周期 | 完成 | `.usage.json` 侧车（useCount / lastUsedAt / success / fail / lastOutcomeAt / state / pinned 在记录里 / createdBy）；`planLifecycle` 纯函数（14 天未用 → stale、30 天 → 归档；只处理 agent/curator 技能；置顶与人工技能跳过；没用过按创建时间锚定）；`recordOutcome` 成功让 candidate/stale 回到 active |
| 固化 | 完成 | `engine/src/evolution/fixate.ts`（依架构规则放在进化上下文）：只有 `trusted` playbook 可固化；步骤去掉坐标只保留文字/描述/资源 ID 定位；技能 id `fix.<app>.<hash>`；初始 candidate；重复固化幂等 |
| curator | 完成 | `engine/src/skills/curator.ts`：`.curator.json` 记 lastRunAt/runCount；默认 7 天间隔、首次调用只记时钟；`dryRun` 只算计划不落盘不推进时钟；`force` 跳过门控；接入 `skills.curator` 协议（host→engine，`dryRun: bool`）与 `skills.curator.reply` |
| 宿主空闲接入 | 完成 | Rust `engine_host::ask_engine_once` 抽共用短生命周期引擎调用；新增 `run_skills_curator`；`src-tauri/src/idle.rs` 在空闲 tick 里对每个空闲分区调一次 curator（dryRun=false，不占空闲学习预算；引擎侧按间隔门控） |

## 验证

- 新增测试：`skills/manager.test.ts`（8）、`skills/curator.test.ts`（3）、`evolution/fixate.test.ts`（3）、`shared/protocol.test.ts` 更新样本与消息数（19 条）；`scripts/host/engine.test.ts` 新增 `skills.curator` RPC 用例；`crates/loop-core` 新增 `host_asks_the_engine_to_curate_skills`。
- `cd engine && pnpm test`：707 通过；`pnpm run typecheck` 通过。
- `cargo clippy -p loop-core -p echo-hand --all-targets --all-features -- -D warnings` 通过；`cargo test -p loop-core --lib engine_host::tests::` 27 通过（3 ignored）。

## 未做 / 后续

- curator 的 LLM 合并 pass（重复技能合并、重写描述）未做；当前只做确定性生命周期流转与 dryRun 报告。
- 技能在执行路径上的实际调用与 `recordOutcome` 回写还没接（引擎当前的运行循环仍走 playbook 回放；技能库先供固化与维护用）。
- 「被定时任务引用的技能不动」：Loop 的定时任务是 Rust 侧调度，引擎的 curator 看不到引用关系，暂未保护。
- 记忆与技能尚未在规划提示词里统一呈现（技能说明层的召回注入留待技能进入执行路径时补）。

## 端侧补齐（2026-12-17）

- **技能接入执行路径**：`engine/src/execution/skill-planner.ts` 的 `SkillPlanner` 把技能声明式步骤接到运行循环（按文字/描述定位当前屏幕元素，带 `via_skill` 写入 `ActionRequested`，走完交给模型判断完成；定位不到/执行失败/被守卫拦下则交给内层）。`engine/scripts/host/engine.ts` 在 `buildPlanner` 里按任务模板（`skills/content.ts` 的 `skillTemplate` 读 notes 的「任务模板：」行）优先选用固化技能；`PlannedAction` 增加可选 `via_skill`，`loop.ts` 写入轨迹。
- **recordOutcome 回写**：`engine/src/skills/outcome.ts` 的 `recordSkillOutcomes` 在运行结束时按 `ActionRequested.via_skill` 去重记一次成败（成功让 candidate/stale 回 active，中止不算）；宿主 `learnFromRun` 调用。
- **固化触发**：`recordReuse` 成功且流程仍为 trusted 时调用 `fixatePlaybook`，把可信流程固化为技能候选。
- **说明层进规划提示词**：`engine/src/skills/recall.ts` 的 `buildSkillBlock` 按当前 app 召回 active/candidate 技能说明（不含步骤），经 `ModelPlanner` 的 `skills` 选项注入提示词；`ModelCalled.input_summary` 标出可用技能条数；影子与复验不注入。
- **curator LLM 合并 pass**：`engine/src/skills/merge.ts` 的 `reviewSkillMerges` 只读出「重复合并 / 描述重写」建议（只处理 agent/curator 且非置顶技能，过滤不存在的 id，不修改技能库）；`skills.curator` RPC 可选 `merge` 参数（默认关闭）。

测试：`execution/skill-planner.test.ts`、`skills/recall.test.ts`、`skills/outcome.test.ts`、`models/planner-skills.test.ts`、`skills/merge.test.ts`、`scripts/host/engine.test.ts` 新增技能执行集成用例。
