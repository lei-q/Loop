# Hermes 规格卡 1：记忆与会话检索

> 来源：`NousResearch/hermes-agent` `v1.0.5`（MIT）。【源码】= 直接看到的行为；【设计】= 给 Loop 的提议。

## 0. 读过的文件

| 文件 | 行数 | 作用 |
|---|---:|---|
| `tools/memory_tool.py` | 482 | 记忆工具入口、schema、写入审批门、注入 system prompt 的边界 |
| `tools/memory_tool_store.py` | 749 | `MemoryStore`：`MEMORY.md` / `USER.md` 的读写、字符预算、批处理、漂移保护 |
| `agent/memory_manager.py` | 994 | 记忆 provider 扇出（内置 + 最多一个外部插件），钩子与后台调用 |
| `agent/memory_context.py` | 186 | 召回内容的围栏（`<memory-context>`）与输出清洗 |
| `agent/background_review.py` | 1553 | 每轮结束后的记忆/技能复盘（分叉 agent + 工具白名单） |
| `agent/system_prompt.py` | — | `_memory_parts` 把记忆块拼进 system prompt |
| `agent/turn_finalizer.py` | — | `_mirror_turn_to_memory` 触发后台复盘 |
| `run_agent.py` | — | `_spawn_background_review` 的门控与线程调度 |
| `tools/session_search_tool.py` | 1209 | 会话检索工具（SQLite FTS5，五种形态，无 LLM） |

## 1. 记忆（`MEMORY.md` / `USER.md`）

### 1.1 两个存储、冻结快照、字符预算

- 【源码】两个纯文本文件，按条目存储，条目之间用 `\n§\n` 分隔；`MEMORY (your personal notes)` 是 agent 的环境/约定/工具坑/教训，`USER PROFILE (who the user is)` 是用户身份、偏好、风格（`tools/memory_tool_store.py:20-24`）。
- 【源码】默认字符预算：`memory_char_limit=2200`、`user_char_limit=1375`，可在配置覆盖（`tools/memory_tool_store.py:187`）。
- 【源码】文件头注释写明设计约束：两者在会话开始时作为**冻结快照**进入 system prompt；会话中途的写入只落盘，不改当前 prompt，以保持前缀缓存完整（`tools/memory_tool.py:1-5`）。
- 【源码】记忆内容进入 system prompt 前做严格威胁扫描（注入/外泄模式），命中直接拒绝（`tools/memory_tool_store.py:28-30`）。原因是污染条目会跨会话持久留在提示里。

### 1.2 工具形态：批处理原子写

- 【源码】只有一个 `memory` 工具：`target` 为 `memory` 或 `user`，`operations` 是 `[{action: add|patch|remove, content?, old_text?}]` 的数组；整批在一次调用里原子生效，字符上限只在最终结果上检查，所以可以「先删旧再加新」腾空间（`tools/memory_tool.py:376-450`）。
- 【源码】旧的单操作参数形态（`action/content/old_text`）仍兼容，`replace` 是 `patch` 的别名（`tools/memory_tool.py:271-289`）。
- 【源码】`old_text` 匹配先字节精确、再折叠引号/破折号/空白后匹配；整个条目精确相等优先于子串；多条目命中报歧义，零命中报最相近的三条提示（`tools/memory_tool_store.py:79-126`）。
- 【源码】文件锁跨进程（Unix `fcntl` / Windows `msvcrt`）；写入前检查文件能否往返解析，外部改动导致漂移时拒绝写入并备份 `.bak`（`tools/memory_tool_store.py:50-62, 261-305`）。

### 1.3 记忆注入与外部 provider

- 【源码】`_memory_parts` 在组装 system prompt 时把 `memory`、`user` 两个块和外部 provider 块拼进去（`agent/system_prompt.py:550-575`）。
- 【源码】`MemoryManager` 允许内置 provider 永远存在，外部插件 provider 同时只允许注册一个（工具 schema 膨胀、后端冲突）；钩子包括 `build_system_prompt`、`prefetch_all(query)`（按当前消息预取相关记忆）、`sync_all(user, assistant)`（轮次结束同步）、`on_turn_start`、`on_session_end`、`on_pre_compress`、`on_memory_write`、`on_delegation`（`agent/memory_manager.py:1-5, 379-522, 662-890`）。
- 【源码】外部调用走后台线程池，带卡死熔断（`_StuckCallGate`：连续超时暂停新调用，间隔放一个探测）与出口脱敏（`agent/memory_manager.py:173-225, 523-562`）。
- 【源码】预取的召回内容用 `<memory-context>...</memory-context>` 围栏包住；流式输出用 `StreamingContextScrubber` 剥掉围栏段，避免把内部召回内容原样吐给用户（`agent/memory_context.py:1-10, 22-60`）。

## 2. 后台记忆复盘（nudge）

- 【源码】每轮回复**交付之后**（`_mirror_turn_to_memory`），若 `final_response` 非空、未被打断、不是 cron 或 `skip_background_review`，就起一个后台线程分叉出一个 `AIAgent`，问「这一轮有没有该存进记忆/技能的东西」；写入直接落盘，主对话与 prompt 缓存不受影响（`agent/turn_finalizer.py:637-660`、`agent/background_review.py:1-10`）。
- 【源码】复盘 fork 继承父会话的 provider/model/凭证与缓存过的 system prompt（同前缀命中缓存）；走路由模型时改为只喂摘要版历史，不走路由时喂完整快照（`agent/background_review.py:1321-1400`）。
- 【源码】复盘的工具是 **dispatch 侧白名单**：`memory` + 技能工具 + `read_file`/`search_files`；写文件、终端等一律拒绝并给出替代提示（`agent/background_review.py:1223-1265`）。
- 【源码】提示词的分工规则（`agent/background_review.py:441-530`）：
  - 两个存储各写各的：`USER.md` 写用户是谁（人设、偏好、沟通与工作风格）；`MEMORY.md` 写环境事实（工具怪癖、项目约定、配置坑、路径与端点）。同一事实只进一个，不能两边都写。
  - 只存**有依据**的事实：对话里的用户消息或工具结果能指到；禁止从话题、语气、工具猜用户特质/水平/情绪；一次性请求不当成长期偏好，除非用户明确说「以后」「总是」；拿不准就不写。
- 【源码】自动复盘有门控：`host_feature_enabled("background_review")`、委派深度为 0、配置 `enabled`；使用本地托管模型时不是立刻跑，而是进空闲队列（`agent/review_idle_queue.py`），等机器空闲再跑；用户显式请求（`/refine`）绕过门控（`run_agent.py:793-870`）。
- 【源码】注释给出成本量级：一次复盘约 30K token，所以 cron 主动 `skip_background_review`（`agent/turn_finalizer.py:652-656`）。

## 3. 会话检索（`session_search`）

- 【源码】面向历史会话的 SQLite 数据库，FTS5 全文检索；**不做任何 LLM 调用**，每种形态都返回数据库里的真实消息（`tools/session_search_tool.py:1-10`）。
- 【源码】一个工具五种形态，按参数推断（`tools/session_search_tool.py:1058-1150`）：
  1. `query` → discovery：按会话去重返回 top-N（默认 3，上限 10），可按 `sort=newest|oldest` 加时间偏置、`after/before` 时间窗（支持 `7d`/`24h`/`2w` 相对时间）、`exclude_session_ids`（最多 20）排除已看过的。
  2. `query + session_id` → 在该会话的压缩谱系内逐条命中。
  3. `session_id + around_message_id` → 以某条消息为中心 ±`window`（默认 5，1–20）。
  4. `session_id` → 读整段会话（或 head/tail）。
  5. 无参数 → 最近会话浏览（默认 10）。
- 【源码】排序与去噪（`tools/session_search_tool.py:36-50, 568-645`）：
  - 隐藏 `kanban`/`subagent`/`tool` 来源的会话；`cron` 来源保留但排在交互会话之后（防止定时任务语料把用户自己的会话挤没）。
  - 同一压缩谱系只保留一条（谱系去重）；当前会话仍在上下文里的行跳过，被隐藏的行会如实披露数量。
  - 标题命中走单独通道，可绕过 FTS；零结果时自动改写成 OR 查询再试一次。
  - 自适应水合：只有排序第一的结果给完整内容，其余只给锚点消息；`detail="full"` 才全部展开。
- 【源码】各形态都有硬上限，防止一次检索把模型上下文打爆（`tools/session_search_tool.py:42-50`）：单条读取内容 2000 字符、滚动窗口工具行 1500 / 文本 8000、工具调用参数预览 200 / 锚点 2000、FTS 扫描行 300。

## 4. 对 Loop 的本土化设计【设计】

### 4.1 落点：新建 `engine/src/memory/` 上下文

Loop 现状：没有“记忆”这个概念，只有全局知识库（页面图、playbook、负向标注，见 `engine/src/knowledge/`）和按账号分区的轨迹（`phone-engine/<分区>/trajectory/...`）。Rust 宿主侧另有 `crates/loop-core/src/memory.rs`，那是「它记住的」——聊天草稿的规则与示例（人设、`rules`、`examples`），跟手机任务运行无关。

建议新增独立上下文，不改现有知识库的语义：

- `engine/src/memory/store.ts`：按作用域存记忆。作用域分两种：`account`（绑定账号/分区）和 `global`（跨账号的 app 环境事实）。条目结构建议：
  `{ id, kind: "user" | "agent" | "app", app?, scope, text, sourceRunId?, createdAt, lastUsedAt, useCount, pinned? }`
- 存储形态：每个分区一个 `memory/` 目录，条目用 JSONL 追加，另存快照；文本索引用简单词项倒排或 `node:sqlite` FTS5（先验证 Node ≥22.18 内置 sqlite 是否支持 FTS5，不支持就退回 JSONL + 倒排）。
- 预算：沿用 Hermes 的字符预算思路，默认 `memory` 2000 / `user` 1400，可配置；超限时用原子批处理「删旧+加新」。

### 4.2 写入路径

- **运行后反思**：在运行结束（裁判/复用回写之后）由低频角色模型读轨迹摘要生成候选记忆操作，参考 Hermes 的提示词原则（只存有依据的事实、两存储分工、一次性请求不当偏好、拿不准不写）。
- **写入即生效于下一次运行**，不修改当前运行的 prompt——对应 Loop 的“每次运行开始时组装规划提示词”。
- **不进判分/守卫**：记忆只作为规划提示词里的「以往经验」段注入，不允许影响守卫判定。
- 账号隔离：`account` 作用域只在本账号分区内召回；`global` 作用域只收 app 环境事实，写入前检查不包含账号对象值（复用 `engine/src/evolution/abstraction.ts` 的 `sensitiveValues`）。

### 4.3 召回与注入

- 规划时（`engine/src/execution/loop.ts` / `engine/src/models/planner.ts` 组装提示词处）按 `app + account + 任务词` 取相关记忆 top-k，按字符预算截断；每次运行开始时取一次冻结，运行中途不重取。
- 召回的块用固定头尾围栏包住（学 Hermes 的 `<memory-context>`），输出侧不需要清洗（Loop 的规划输出是结构化动作，不会原样复述提示词，但仍要在日志与轨迹里标记哪些是召回的记忆，便于归因）。
- 任务开始前 Rust 侧组装 `compose_brief`（`crates/loop-core/src/phone_task/mod.rs:595`）时也可以把 top-k 记忆摘要带进任务卡，但主路径放在引擎内。

### 4.4 会话/历史检索

- 历史轨迹已有按账号分区的 `events.jsonl`；新增 `engine/src/memory/history-index.ts`：为每次运行产出一条索引记录（runId、任务模板、app、结果、失败标签、摘要、关键页面文字），按账号建 FTS/倒排。
- 提供两处能力：
  1. **运行前召回**：按任务模板 + app 找相似历史运行摘要，作为「以往经验」拼进提示词（复用 Hermes 的标题命中 + 时间窗 + 谱系去重思路）。
  2. **规划器可选动作**（后续）：`search_history(query)` 返回真实运行摘要，不调 LLM；带硬上限（条数、单条字符）。

## 5. 验收清单

- 单测：`MemoryStore` add/patch/remove 原子批处理、字符预算只在最终结果检查、超限回滚、`old_text` 精确/折叠匹配与歧义报错、文件漂移拒绝写入。
- 单测：按账号隔离（A 账号的记忆不出现在 B 账号的召回）；`global` 写入拒绝含对象值的文本。
- 单测：运行中途写入不改变当前运行已组装的提示词（冻结快照语义）。
- 单测：召回预算截断、top-k 排序、固定围栏格式（golden）。
- 单测：历史索引的查询、时间窗、谱系去重、单条/总字符上限。
- 端到端：用 M1 只读任务集做开关对照，比较步数、模型调用数、成功率、自愈率；记忆写入不增加守卫放行。
