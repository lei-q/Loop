# Hermes 规格卡 3：后台复盘与研究 worker

> 来源：`NousResearch/hermes-agent` `v1.0.5`（MIT）。【源码】= 直接看到的行为；【设计】= 给 Loop 的提议。

这一卡对应「进化研究 worker」：把一次运行/一轮对话变成可复用的记忆、技能补丁与研究结论的离线过程，以及它的调度、隔离、成本控制。

## 0. 读过的文件

| 文件 | 行数 | 作用 |
|---|---:|---|
| `agent/background_review.py` | 1553 | 每轮后的分叉复盘：触发、提示词、工具白名单、缓存对齐 fork、取消与抢占 |
| `agent/turn_finalizer.py` | — | `_mirror_turn_to_memory`：交付后触发复盘 |
| `run_agent.py` | — | `_spawn_background_review`：门控、队列、结构化克隆 |
| `agent/review_idle_queue.py` | — | 机器空闲后再跑的门控队列 |
| `agent/curator.py` | — | 后台 curator 的 LLM 合并 pass（同样的 fork 模式，低频） |
| `agent/curator_backup.py` | — | 合并前快照 |
| `tools/skill_provenance.py` | — | 写入来源标记（`background_review` 等） |

## 1. 触发与门控

- 【源码】触发点在回合收尾：`final_response` 非空、未被打断、非 `skip_background_review`（cron 跳过，注释说明一次复盘约 30K token，无人看管时不划算）、且 `review_memory`/`review_skills` 任一为真时，起后台线程做复盘（`agent/turn_finalizer.py:637-660`）。
- 【源码】门控（`run_agent.py:793-870`）：`host_feature_enabled("background_review")`；自动复盘要求委派深度为 0；配置 `enabled`；使用本地托管模型（managed local llama-server）时不是马上跑而是进空闲队列，等机器空闲；每到回合边界对父历史做**结构化深拷贝**（fork 的清理逻辑会原地改消息，浅拷贝会污染实时历史）；父会话的 profile/context 会随线程传递。

## 2. fork 机制：同口径、白名单、不碰主会话

- 【源码】复盘 fork 是一个新的 `AIAgent`，继承父会话的实时运行时（provider、model、凭证）和**缓存的 system prompt**，命中同一前缀缓存；`build_cache_parity_fork` 负责构造（`agent/background_review.py:1-10, 1068+`）。
- 【源码】历史喂法两种：走同一模型/路由时喂完整消息快照（缓存热）；走辅助路由时喂 `_digest_history` 的摘要版（缓存本来就冷，省 token）（`agent/background_review.py:1321-1400`）。
- 【源码】工具白名单是 **dispatch 侧**的（不改模型看到的 `tools[]` 定义，否则前缀缓存失配）：只允许记忆、技能管理工具和只读的 `read_file`/`search_files`；写文件、终端、其他工具调用直接被拒并给出替代工具提示；配置里的 `extra_tools` 可以再加工具（例如人工审批的提案工具）（`agent/background_review.py:1223-1265`）。
- 【源码】复盘 fork 的用量记到父会话名下；取消与抢占：一个真人回合可以立刻抢占正在跑的复盘；非真人注入的回合最多等后台工作 120 秒；显式 `/refine` 可带 focus 指令并绕过自动门控（`agent/background_review.py:35-60, 66-165`）。

## 3. 提示词的结构（值得整套借鉴的部分）

`agent/background_review.py:441-660` 有三套提示词：`_MEMORY_REVIEW_PROMPT`、`_SKILL_REVIEW_PROMPT`、`_COMBINED_REVIEW_PROMPT`。共同骨架：

1. **任务一句话**：「回顾上面的对话，有合适的东西就更新记忆/技能库」。
2. **记忆路由块（`_MEMORY_ROUTING_BLOCK`）**：两个存储各写各的（USER.md 写人，MEMORY.md 写环境/约定/坑）；事实只进一个；**只存有依据的事实**；不推断；一次性请求不升格为长期偏好；拿不准就不写。
3. **技能形状契约（`_LESSON_LAYER_BLOCK`）**：
   - 技能是「一类任务怎么做最对最快，按这个用户的要求」，未来会话能照着第一次就做对。
   - **过程优先**：按执行顺序写步骤 + 具体命令/工具调用 + 决策点；坑挂在它影响的步骤上。
   - 坑写成「可泛化的规则 + 一句为什么（机制）」，祈使句；不写「这次发生了什么」的叙事。
   - 不放 PR/issue 号、日期、工单号、引用用户原话作为内容——规则要脱离事件本身成立。
   - 同一教训两次算一条规则：先搜现有技能里是否已有，加强/澄清而不是再抄一遍。
   - 不复述仓库 AGENTS.md、工具 schema 已经教过的东西；技能写工作流和坑。
   - 常驻规则（用户长期偏好、每次都要过的关卡）放 SKILL.md 正文，references/ 放偶尔才需要的深度（决策表、食谱、领域注释），按主题命名，不按日期/事故命名。
   - 写错了原地改那句误导的话，不在下面追加「UPDATE: 其实……」。
4. **不要记录（`_DO_NOT_CAPTURE_BLOCK`）**：
   - 环境依赖型失败（缺二进制、刚装完的错、路径不匹配、没配凭据、没装包）——用户能修，不是持久规则；
   - 对工具/功能的负面断言（「X 用不了」）——环境修好后会变成模型自我设限；
   - 会话里已经自愈的临时错误——教训是重试模式，不是原错误；
   - 一次性任务叙事；
   - 没真正找到办法的未解决失败——不要把失败尝试写成「可靠流程」；最多只写你独立确信的替代方法。
5. **动作优先级**（技能提示词里）：先改这次加载过的技能 → 再改已有伞形技能 → 再给它加支持文件 → 最后才新建类级伞形技能（名称必须是类级的，不能是 PR 号/错误串/「fix-X-today」）。
6. **读前写**：patch/edit 前必须本次复盘里 `skill_view` 过；拒绝后只允许重试一次不循环。
7. **「Nothing to save」是合法选项**，但技能复盘那边明确说不要当默认：多数会话至少有一条小更新。

## 4. curator 的 LLM 合并 pass

- 【源码】`run_curator_review` 在自动状态流转之后，若 `consolidate` 打开且有待整理候选，分叉一个 `AIAgent` 用辅助客户端跑 `CURATOR_REVIEW_PROMPT`（默认合并关闭）。它可以 `pin / archive / consolidate / patch`，**永不删除，只归档**；`dry_run` 模式只报告不改库（`agent/curator.py:1-9, 932-1025, CURATOR_REVIEW_PROMPT`）。
- 【源码】合并 pass 前后做技能集 diff（`_diff_and_classify`、`_reconcile_classification`），把「被吸收进谁」「为什么被修剪」整理进运行报告，方便人工复核与回滚（`agent/curator.py:520-760`）。

## 5. 对 Loop 的本土化设计【设计】

### 5.1 Loop 现状

- 引擎已有：`engine/src/evolution/evolver.ts`（`abstractAll`、`ProcessedLedger` 按 runId 去重）、`abstraction.ts`（规则验收 + 模型复核、抽取转移、对象值收集）、`attribution.ts`（失败归因 9 类）、`reuse-feedback.ts`（复用回写）、`proposals.ts`（提案队列）、`revalidation.ts`（空闲复验壳子）。
- 引擎入口 `engine/scripts/host/engine.ts` 在 `run.finished` 后：复用回写 → 若 `origin==="chat"` 且成功且裁判通过则 `abstractAll`（`engine/scripts/host/engine.ts:560-600`）；另有独立脚本 `scripts/evolve.ts`、`attribute-failures.ts`、`backfill-negatives.ts`。
- 缺的是：① 一个统一的「运行后复盘」worker（同时产记忆、技能补丁、研究结论）；② 空闲窗口里的研究调度；③ 轨迹摘要（digest）机制与 token 预算。

### 5.2 建议新增 `engine/src/evolution/research/`（或 `reflection.ts`）

- 输入：一次运行的轨迹摘要（不是全量事件）+ 结果/裁判/失败标签 + 当前相关技能与记忆快照。
- 轨迹摘要参照 `_digest_history`：保留首尾与关键节点（任务目标、每步动作与页面摘要、失败/守卫拦截、最后画面文字），中段截断成工具调用摘要；带字符/token 预算上限。Loop 已有 `engine/src/execution/observation-record.ts` 与轨迹事件，可据此生成。
- 输出三类，分别走不同落点：
  - 记忆操作（add/patch/remove）→ `engine/src/memory/`（规格卡 1）；
  - 技能补丁候选 → `engine/src/skills/` 候选版本（规格卡 2）；
  - 研究结论/提案（失败根因、E2/E3 提案、fixture）→ `engine/src/evolution/proposals.ts`。
- 提示词直接翻译 Hermes 的三块结构（路由/形状契约/不要记录），把「技能」换成 Loop 的页面图/playbook/技能三层术语。

### 5.3 调度与隔离

- 触发：运行结束后（`recordReuse` 之后）与空闲窗口（`IdleRevalidation`/curator 同队列）两种；共享预算（次数/费用/时长）。
- 因为引擎是每次运行一个 JSON-RPC 子进程，「后台线程」在 Loop 里变成**宿主触发的一次短运行**或**独立的 worker 进程**：建议在协议层加一个 `evolution.research_queue`（对称于 `knowledge.revalidation_queue`），由宿主空闲时来问，再以专用 origin 启动；或者在宿主空闲 tick 里直接调用 `engine/scripts/reflect.ts`。
- 工具面模型：worker 只能通过显式操作接口写记忆/技能候选/提案；没有设备访问、没有任意文件写（Loop 引擎本来就是进程内模块，不做 bash）。
- 幂等：沿用 `ProcessedLedger`（同一次运行只复盘一次），加 `--dry-run` 报告模式。

### 5.4 成本控制

- 复盘用低频角色模型（`engine/src/models/router.ts` 的 roles：`learning`/`judging`/`evolution`）。
- 摘要预算上限 + `maxSteps` 上限；记录每次 worker 的 token/费用到账本（宿主已有 `maxCostCny` 预算字段可接）。
- cron 类无人看管的运行不自动复盘（学 Hermes 的 `skip_background_review`）。

## 6. 验收清单

- 单测：轨迹摘要器在超长轨迹下的预算截断（首尾保留、关键事件不丢）。
- 单测：`ProcessedLedger` 幂等（同一 runId 只复盘一次）。
- Golden 测试：三类输出的解析与校验（非法记忆操作拒绝、非法技能步骤拒绝）。
- 单测：`dry_run` 只写报告不改库。
- 集成：一次失败运行 → 失败归因 → 复盘 worker 产出提案 + 记忆候选；一次成功运行 → 复盘产出技能候选或「Nothing to save」。
- 评测：对比开启复盘前后的自愈率、首次成功率、步数、成本；检查提案质量抽样。
