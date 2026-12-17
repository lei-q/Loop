# Hermes 规格卡 2：技能生命周期与 curator

> 来源：`NousResearch/hermes-agent` `v1.0.5`（MIT）。【源码】= 直接看到的行为；【设计】= 给 Loop 的提议。

## 0. 读过的文件

| 文件 | 作用 |
|---|---|
| `tools/skill_manager_tool.py` | 技能增删改入口 `skill_manage`、校验、锁、账本前置捕获、安全扫描 |
| `tools/skill_manager_guards.py` | 后台复盘的前置/删除/读前写守卫、固定技能守卫、路径校验 |
| `tools/skill_manager_batch.py` | `operations` 原子批处理（任何一步失败整体回滚） |
| `tools/skill_manager_scan.py` | 写前/写后扫描基线对比，只拦新增问题 |
| `tools/skill_usage.py` | 使用统计侧车 `.usage.json`、生命周期状态、归档 |
| `tools/skill_ledger.py` | 每次变更的 JSONL 审计账本 + 按内容寻址的备份块，支持单次回滚 |
| `tools/skill_provenance.py` | 技能来源标记（如 `background_review`） |
| `agent/curator.py` | 后台维护编排：无活动触发、自动状态流转、可选 LLM 合并 pass、报告 |
| `agent/curator_backup.py` | 合并前整树快照、快照保留清理 |

## 1. 技能是什么、放在哪

- 【源码】技能是 agent 的**程序性记忆**（窄的“怎么做 X”），区别于记忆里的宽泛事实。新技能落在 `~/.hermes/skills/`（或配置目录），已有技能原地修改；布局 `<skills>/[category/]<skill>/SKILL.md`，可选 `references/ templates/ scripts/ assets/`（`tools/skill_manager_tool.py:1-10`）。
- 【源码】`SKILL.md` 有 frontmatter（名称、描述等），有名称/类别/描述预算/内容大小校验（`tools/skill_manager_tool.py:140-215`）。

## 2. `skill_manage`：动作与守卫

- 【源码】动作集合：`create`、`edit`、`patch`（`old_string`/`new_string` 局部替换，优先）、`delete`、`write_file`、`remove_file`；还支持 `operations` 数组的原子批处理，任何一步失败整个批处理回滚（`tools/skill_manager_tool.py:820-870, 874+`）。
- 【源码】调用顺序：批处理分流 → 后台复盘前置检查 → 写入门禁（暂存审批，技能太大不能内联审）→ 参数形状校验 → 名称校验 → 每技能互斥锁 → 账本前置捕获（失败不阻断）→ 执行 → 成功后记账（`tools/skill_manager_tool.py:820-870`）。
- 【源码】写后安全扫描：`scan_skill` + 基线对比，只把**新增**的问题视为违规；扫描判定为危险直接返回错误让模型换写法；扫描器本身失败时也拒绝写入（`tools/skill_manager_tool.py:65-85`）。
- 【源码】后台复盘里的硬守卫（`tools/skill_manager_guards.py`）包括：
  - 读前写守卫：复盘 fork 要 patch/edit 已有 `SKILL.md` 前，必须在本次复盘里先 `skill_view` 看过（对话里早先引用的不算）；新技能/新支持文件不需要。
  - 删除守卫：后台复盘不能删除技能；curator 的合并删除只允许「被吸收进某个技能」并在总结里声明。
  - 固定/锁定技能：`hermes curator lock` 过的技能拒绝修改；固定（pinned）技能跳过所有自动流转。
- 【源码】`skill_view` / `skills_list` 是读工具；`skill_manage` 的描述里写明 `patch` 是首选（避免整文件重写）。

## 3. 账本、备份、回滚

- 【源码】每次技能变更（任何操作者）向 `~/.hermes/skills/.curator_ledger.jsonl` 追加一行，包含前后文件清单，文件内容按 sha256 去重存到 `~/.hermes/.curator_backups/blobs/`。选 JSONL 不选状态库是为了持久、可 grep、不受库重置影响（`tools/skill_ledger.py:1-10`）。
- 【源码】账本是遥测不是门禁：除 `rollback_entry` 外所有公开写路径都吞掉错误只打日志；`rollback_entry` 的安全捕获失败则 fail closed。删除/归档/清除类回滚会恢复完整包（不只是磁盘上剩下的部分）。
- 【源码】curator 跑 LLM 合并 pass 前做整树快照（`curator_backup.snapshot_skills`），否则只清理旧快照（`agent/curator.py:950-970`）。

## 4. 使用统计与生命周期

- 【源码】使用遥测放侧车文件 `~/.hermes/skills/.usage.json`，按技能名做键，**不写 frontmatter**（不污染用户手写的 SKILL.md 和内置/市场技能）；计数写入是尽力而为、原子且跨进程加锁；由 `skill_manage` 显式写入 `created_by: agent` 标记，不靠目录位置推断（`tools/skill_usage.py:1-6`）。
- 【源码】状态机：`active → stale → archived`；归档是移动到 `.archive/` 目录（可恢复，不是删除）；`pinned` 与状态正交，跳过自动流转（`tools/skill_usage.py:36-44`）。

## 5. curator：无活动触发的后台维护

- 【源码】**没有 cron 守护进程**：agent 空闲且距上次运行超过 `interval_hours` 时，`maybe_run_curator()` 才跑；默认值：运行间隔 7 天、最小空闲 2 小时、14 天未用标 `stale`、30 天未用归档；LLM 合并默认关闭（`agent/curator.py:1-9, 41-46`）。
- 【源码】`should_run_now` 的门：启用、未暂停、`last_run_at` 存在且超过间隔。首次观察只把 `last_run_at` 设为现在并等一个间隔，新安装/升级不会在第一个 tick 改动技能库（`agent/curator.py:170-184`）。
- 【源码】确定性状态流转（纯函数、无 LLM，`apply_automatic_transitions`，`agent/curator.py:210-275`）：
  - 只看 curator 管理的技能（`created_by: agent`），内置/固定/被 cron 引用的技能不动。
  - 第一次见到的记录先锚定时钟再延后；从未用过的技能（`use_count==0`）以创建时间为锚，且在 `stale_after_days` 之前绝不归档——「没用过」是缺证据不是陈旧。
  - 锚点取 `last_activity_at`，没有则 `created_at`；`anchor <= archive_cutoff` 归档；`anchor <= stale_cutoff` 且为 active 标 stale；stale 之后又用则回到 active。
- 【源码】`run_curator_review` 一次 pass 的顺序：自动流转 →（可选）LLM 合并 pass → 写状态 → 写报告（`REPORT.md`，路径记入 `.curator_state.last_report_path`）→ 通知（`agent/curator.py:932-1025`）。`dry_run` 跳过自动流转并让 fork 只报告不改库，不推进 `last_run_at`。
- 【源码】curator 的 LLM 提示词定位是「搭雨伞的合并 pass，不是被动审计也不是查重器」：目标是**类级**的指令与经验库，一个会话一个窄技能是失败形态；可以 `pin/archive/consolidate/patch`，但永不删除，只能归档（`agent/curator.py` 内 `CURATOR_REVIEW_PROMPT`）。
- 【源码】curator 的统计与报告：每次运行记录 `marked_stale/archived/reactivated/checked/seeded` 计数、耗时、LLM 元信息，写 `run.json` 与 `REPORT.md` 到报告目录（`agent/curator.py:716-850, 1024+`）。

## 6. 对 Loop 的本土化设计【设计】

### 6.1 Loop 现状

- 技能在 `engine/src/skills/`：`sandbox.ts` 是声明式宏动作（`SkillStep { primitive, args?, target? }`，只允许白名单原语，经原语网关执行）；`skill-port.ts` 有 `SkillPackage { id, version, content, source, signature }` 与 `SignatureVerifier`；`builtin.ts` 目前只有一个内置技能（小红书通用设置）。
- 领域设计里「固化」「空闲复验」「提案队列」标注未实现（`engine/doc/领域设计/进化.md`），其中 revalidation 在代码里已有基础（见 P1 计划）。
- Rust 宿主侧 `crates/loop-core/src/skill.rs` 有旧的「技能」概念（每日计划、教一教保存的 YAML），与引擎 skill 不是同一套；本卡的落点只在引擎侧与空闲调度衔接。

### 6.2 建议补齐的能力

1. **技能包加说明层**：在 `SkillPackage` 内容里加 `SKILL.md` 风格说明（frontmatter：name/description/适用 app；正文：何时用、步骤要点、坑）+ 可执行 `steps`。步骤仍走 `SkillSandbox` 白名单原语；说明只进规划提示词。版本仍由内容哈希推出（沿用 `contentVersion`）。
2. **技能管理操作**：在引擎新增 `engine/src/skills/manage.ts`（对应 `skill_manage`）：`create / patch / edit / archive / (delete 仅维护方) / write_file / remove_file`，批处理原子 + 互斥锁 + 校验（名称、描述长度、内容上限、步骤合法性）。
3. **使用统计侧车**：每个技能记录 `use_count / last_used_at / success / fail / last_outcome_at / state(active|stale|archived) / pinned / created_by`，存知识库目录旁（不进技能内容）。
4. **生命周期流转**：照 Hermes 阈值起步（14 天未用 → stale，30 天 → archive 到 `.archive/`，可恢复；pinned 跳过；从未用过以创建时间锚定；成功复验或复用即刷新）。不过这次直接由**空闲窗口**触发（复用 P1 的 idle 调度），不另造定时器。
5. **curator 合并 pass**（可后置）：空闲窗口里用低频模型做一次「类级合并」：合并重复技能、重写描述、给出补丁候选；先做 `dry_run` 报告模式，只写报告不落库，观看若干轮后再开写入。
6. **审计账本 + 回滚**：追加 `skills/.ledger.jsonl`，变更前把技能包内容按哈希存到 `skills/blobs/`；提供 `rollback(skillId, ledgerEntry)`。
7. **固化**：可信 playbook（达到置信度）→ 生成技能候选（说明由低频模型按模板写，或先只搬步骤），经离线回放/复验通过后走正常晋升。
8. **只自动处理可自动的技能**：内置技能、用户手写技能、被定时任务引用的技能不动；删除只允许归档。

### 6.3 与现有模块的接口

- 知识库 `KnowledgeStore.admit` 照旧是唯一写入口（或把技能并入同一 admitted store，由你决定；若拆开，新增 `SkillStore` 单独目录）。
- `engine/src/evolution/proposals.ts` 接 curator 的报告数据（提案类型可加 `skill_patch`）。
- `revalidation.ts` 的空闲调度接口上增加 `curator` 任务类型，同窗口共享预算。

## 7. 验收清单

- 单测：`skill_manage` 批处理原子（第二步失败时第一步已回滚）、互斥锁、校验错误文案。
- 单测：读前写守卫拒绝未先 `skill_view` 的 patch，放行新建。
- 单测：生命周期流转表（14/30 天边界、inactive 锚点、pinned、cron 引用保护、复用后回 active、归档可恢复）。
- 单测：账本记录 + 按条目回滚（含支持文件完整恢复）。
- 单测：curator `dry_run` 不落库、不推进 `last_run_at`；报告字段完整。
- 集成：空闲窗口内完成一次「复验失败 → 技能补丁候选 → 报告」的闭环，并保留轨迹。
