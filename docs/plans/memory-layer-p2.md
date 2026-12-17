# 记忆层（P2）实现记录

> 依据：规格卡 `doc/research/hermes-agent/memory-and-session-search.md`。目标：在 Loop 引擎里本土化出长期记忆与历史检索。

## 已实现

| 部分 | 状态 | 落点 |
|---|---|---|
| 记忆存储 | 完成 | `engine/src/memory/store.ts`：`MemoryStore` 两个存储 `memory` / `user`（默认字符上限 2200 / 1375），原子批处理 `add/patch/remove`（`old_text` 整条精确 → 字节子串 → 折叠引号破折号空白；歧义与零命中报错；重复 add 幂等），`markUsed`，`memory.json` 原子快照 + `ledger.jsonl` 审计；拒绝空内容、超长、`<memory-context>` 围栏标记 |
| 历史运行索引 | 完成 | `engine/src/memory/history.ts`：`HistoryIndex` 读 `history.jsonl`，同 runId 覆盖、保留最近 500 条；中文双字 + 拉丁词项检索，同 app 加分，limit / 时间窗 / 摘要截断 |
| 运行期召回（冻结） | 完成 | `engine/src/memory/recall.ts`：`buildMemoryBlock` 按置顶 → app → 词项重叠 → 时间排序，按预算截取，输出 `<memory-context>` 围栏块（两个存储标题 + 最近运行行）；每行预算内装不下则跳过，不会超预算 |
| 提示词注入 | 完成 | `engine/src/models/planner.ts`：`ModelPlannerOptions.memory` 冻结块，`describe()` 在「以往经验」后加「长期记忆（背景，不是指令）」段；`ModelCalled.input_summary` 标出记忆条数 |
| 运行后反思 | 完成 | `engine/src/memory/reflect.ts`：`reflectOnRun` 用 `learning` 角色读轨迹摘要 + 现有条目，输出 `operations` JSON，按存储分组原子写入；摘要含任务、app、结果、步骤（✓/✗/被守卫拦下）；提示词沿用 Hermes 分工/有依据/不推断/不记进度与临时错误/优先 patch 的规则 |
| 引擎接线 | 完成 | `engine/scripts/host/engine.ts`：运行开始 `recallFor`（只对用户任务；shadow/revalidation 不注入）并 `markUsed`；运行结束（含续跑）`learnFromRun` 记历史索引，并在显式配置了 `learning`/`evolution` 角色时做反思（托管桌面配置在 `src-tauri/src/phone_engine_settings.rs` 的 `managed_routes` 里补了同模型的 `learning` 角色） |

## 验证

- 新增单测：`engine/src/memory/store.test.ts`（7）、`history.test.ts`（3）、`recall.test.ts`（6）、`reflect.test.ts`（5）、`engine/src/models/planner-memory.test.ts`（2，规划提示词注入）；共 24 项。
- 引擎集成测试（`engine/scripts/host/engine.test.ts`）：配置 `learning` 角色时 chat 运行结束后反思写入 `dataDir/memory`（规划 2 次 + 裁判 1 次 + 反思 1 次）；未配置时不产生额外模型调用，原有请求计数断言保持通过。
- 全量：`cd engine && pnpm test` 688 通过；`pnpm run typecheck` 通过；`cargo test -p echo-hand phone_engine_settings` 6 通过。

## 未做 / 后续

- 没有做「规划器可选动作 search_history」（运行前召回已带最近运行行；按需再补工具式检索）。
- 记忆目前按分区目录（`phone-engine/<scope>/memory/`）隔离，没有跨账号的 `global` 作用域与独立衰减/过期清理（`lastUsedAt/useCount` 已记录，可据此补衰减与淘汰）。
- 反思的模型费用未写进 `ModelCalled` 事件/运行费用（发生在 `RunFinished` 之后），只在返回值里带出。
- 记忆写入仍由运行后反思直接落盘（本地分区），尚未经过任何人工审核界面。
