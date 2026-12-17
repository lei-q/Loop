# Hermes 规格卡 4：agent 循环的健壮性（上下文压缩、prompt 缓存、错误分类与重试）

> 来源：`NousResearch/hermes-agent` `v1.0.5`（MIT）。【源码】= 直接看到的行为；【设计】= 给 Loop 的提议。

## 0. 读过的文件

| 文件 | 作用 |
|---|---|
| `agent/context_compressor.py`（及 `context_compressor_prune/tail/summary/sampling/window/durable/telemetry.py`、`micro_compaction.py`） | 自动上下文压缩：裁剪工具输出、保护首尾、辅助模型摘要中段、滚动摘要 |
| `agent/prompt_cache_boundary.py` | 构建方声明的稳定前缀登记，供 Anthropic 缓存断点使用 |
| `agent/prompt_cache_clock.py` | 每条路由的缓存时钟：档位、保证到期、估计到期、置信度 |
| `agent/prompt_cache_routes.py` | 从真实用量学习每条路由的实际缓存行为 |
| `agent/prompt_cache_scope.py` | 轮转稳定的逻辑缓存作用域（压缩谱系根） |
| `agent/background_review.py` | 缓存对齐 fork（复用父会话 system prompt 与前缀缓存） |
| `agent/error_classifier.py` | API 错误分类 → 恢复策略（重试/换凭证/回退/压缩/中止） |
| `agent/retry_utils.py` | 抖动退避、`Retry-After` 解析、配额重置时间语法解析 |
| `agent/fallback_cooldown.py`、`agent/primary_auth_fallback.py`、`agent/auxiliary_rate_limit_backoff.py` | 回退冷却、主凭证回退、限流退避 |

## 1. 上下文压缩（`ContextCompressor`）

- 【源码】定位：用一个便宜的辅助模型摘要中间回合，首尾受保护；摘要迭代更新（上次摘要作为下次输入）；先裁剪工具输出；预算按模型窗口缩放（`agent/context_compressor.py:1-3`）。
- 【源码】类声明：`prune tool results, protect head/tail, summarize the middle with an LLM, and iteratively update the previous summary on later compactions`（`agent/context_compressor.py:2055-2061`）。
- 【源码】预算推导：先解析模型上下文长度（`get_model_context_length`），按百分比得到 `threshold_tokens`，再推导 `tail_token_budget`（`tail_mode="lean"` 等）与 `max_summary_tokens`；有「阈值上限」配置会被钳制到窗口内（`agent/context_compressor.py:2089-2160, 2532-2630`）。
- 【源码】工具输出先做逐工具摘要（`_summarize_tool_result` 对 terminal/write_file/search_files/browser/web_extract/delegate_task/execute_code/skill_view/clarify/skill_manage/skills_list/cronjob_manage/process_manage 等各有模板），而不是把大段工具结果原样留在消息里（`agent/context_compressor.py:1577-1860`）。
- 【源码】其他机制（按模块名与引用确认）：中段摘要采样（`context_compressor_sampling.py`）、窗口压缩与摘要视图（`context_compressor_window.py`）、持久化状态（`context_compressor_durable.py`）、LLM 前跳过（`prellm`）、微压缩滚动摘要（`micro_compaction.py`）、压缩遥测。
- 【源码】摘要调用失败分类处理（`_classify_summary_failure`、`_SummaryFailureKind`）：区分拒绝、配额/权限错误、超时；分析出可重试的一次固定路由（`pin_summary_route`，只对本次重试生效，不让卡死的旧 worker 拿到）（`agent/context_compressor.py:110-135, 611-760`）。
- 【源码】`context_compressor_tail.py` 会在压缩前把陈旧尾部工具结果降级成存根（`demote_stale_tail_tools`），并保护「技能安全规则」不被裁掉。

## 2. prompt 缓存

- 【源码】**稳定前缀登记**：技能/webhook/cron 构建方把「大段静态脚手架 + 小段易变尾部」拼成一条 user 消息时，只由构建方登记稳定前缀；缓存规划器在边界放断点。故意不在请求时解析标记串（技能正文里也可能出现标记）。进程内 LRU，最多 32 条 / 4MB（`agent/prompt_cache_boundary.py:1-60`）。
- 【源码】**缓存时钟**：每次成功请求记一条（读或写了缓存）：请求实际报的档位、发送时间、响应证明的档位（Anthropic ephemeral 5m/1h、OpenAI Responses ttl 30m/12h）以及覆盖截止时间。两个端点：`guaranteed_until`（最早覆盖截止，保证还热）与 `estimated_until`（最晚截止，之后按冷处理）。事件绑定 session + 完整路由（provider、规范化 base_url、model）+ 持久上下文代次（压缩/裁剪归档的行数），任何一项变了窗口即 `unknown`（`agent/prompt_cache_clock.py:1-50`）。
- 【源码】**路由学习**（`prompt_cache_routes.py:1-30`）：从真实响应用量里学每条路由的实际缓存行为，不发探测请求。规则：`no-cache`（≥2 次尝试从不读回）、`write-on-hit`（≥2 次命中却重写了整个前缀）、学到的寿命（≥2 次超过历史最长命中的间隔后读空，取比档位短的那个；keep-alive 在最短间隔的 5/6 触发）。每条规则需要两个不同会话的一致样本；事实 7 天过期重学；一条小 JSON/配置，键为 `(provider, 规范化 base_url, model, explicit|implicit)`。
- 【源码】**作用域**：缓存键按压缩谱系的根算，压缩轮转会新建物理 session 但不换缓存桶；`/new` 开新桶；fork 子会话（branch、delegate、tool）与父隔离，同一父的委派子共享一个兄弟作用域（`prompt_cache_scope.py:1-10`）。
- 【源码】**缓存对齐 fork**：后台复盘的 fork 复用父会话缓存的 system prompt 与相同前缀（`background_review.py:1-10, 1068+`）。
- 【源码】**冻结快照**：记忆在会话开始时冻结进 system prompt，中途写盘不改 prompt（`memory_tool.py:1-5`），就是为前缀缓存服务。

## 3. 错误分类与重试回退

- 【源码】`FailoverReason` 是优先级排序的错误分类管线，把 API 异常映射成 `ClassifiedError`，其恢复提示（retry / rotate credential / fallback / compress / abort）由 `run_agent.py` 的重试循环直接消费，不再到处匹配字符串（`agent/error_classifier.py:1-5, 35-65`）。类别包括：`auth`、`auth_permanent`、`billing`、`rate_limit`、`upstream_rate_limit`（回退模型，key 没问题）、`upstream_blocked`、`region_blocked`、`overloaded`、`server_error`、`timeout`、`ssl_cert_verification`、`context_overflow`（触发压缩而不是切换）、`payload_too_large`（压缩载荷）、`image_too_large`（缩图重试）、`image_corrupt`（剥离图片重试）、`model_not_found`（回退模型）、`provider_policy_blocked`、`data_policy_denied`、`content_policy_blocked`（同请求不要原样重试）、`guardrail_blocked`、`model_entitlement`、`incomplete_response` 等。
- 【源码】`retry_utils.py:1-5`：带抖动的退避（避免多会话同时打限流 provider 造成重试风暴）；解析 `Retry-After`（数值与 HTTP-date、大小写头）；解析多种供应商写在错误体里的重置时间语法（`quotaResetDelay`、`resets in 4hr 5min`、`try again in 6m0s` 等，`retry_utils.py:25-80`）。
- 【源码】回退冷却（`fallback_cooldown.py`）、主凭证回退（`primary_auth_fallback.py`）、限流自适应退避（`auxiliary_rate_limit_backoff.py`）各自独立成模块。

## 4. 对 Loop 的本土化设计【设计】

### 4.1 Loop 现状

- 模型接入在 `engine/src/models/`：`router.ts` 角色→模型路由；`planner.ts` `ModelPlanner`；`judge.ts` 裁判；`failure-reviewer.ts`；`pi-client.ts` 是对 `@mariozechner/pi-ai` 的适配；`json.ts` 负责解析模型的 JSON 输出。
- 执行循环在 `engine/src/execution/loop.ts`（1024 行）与 `run.ts`：每次决策要把当前观察、历史动作、页面图/playbook 召回拼进提示词；步数上限由 `maxStepsPerAttempt`/`maxAttempts` 控制；守卫判定有超时策略（超时按“拿不准即放行”，不在本卡改动）。
- 没有：上下文预算/压缩、错误分类与统一重试策略、显式 prompt 缓存策略（只能依赖 pi-ai 与服务商自动前缀缓存）。

### 4.2 建议先做的两项（按收益/风险）

1. **错误分类 + 统一重试策略**（改 `engine/src/models/pi-client.ts` 或新增 `models/errors.ts`）：
   - 把错误分成：限流（`rate_limit`/`upstream_rate_limit`）、过载/5xx、超时、鉴权/计费、模型不存在、上下文超限、内容策略拒绝。每类给出动作：抖动退避重试（读 `Retry-After`）、换路由/回退模型、触发上下文压缩后重试、直接失败并给出用户可读原因。
   - 角色差异：守卫判定的超时语义保持原样；规划/裁判角色可重试；学习/进化角色可以更长的退避。
   - 复用 Loop 已有的账本字段记录每次重试的成本。
2. **上下文预算与摘要**（改 `engine/src/execution/loop.ts` 的历史/观察组装 + 新增 `execution/context-budget.ts`）：
   - 估算 token（按字符近似），超过阈值时：先裁剪最旧的大块观察文字（控件树文本、列表条目）为摘要；保留首段（任务目标/子目标）和尾部（最近 2–3 步观察 + 当前画面）；中段用低频角色模型摘要成「已做过什么、卡在哪」。
   - 学 Hermes 的 `_summarize_tool_result`：对控件树/列表/文本输出做结构化摘要（保留按钮与关键文字，去掉冗余节点）。
   - 摘要失败有分类处理，不让摘要失败把主任务杀掉。

### 4.3 prompt 缓存（低成本改动）

- 组装规划提示词时把稳定内容（系统指令、角色说明、当前 run 开头冻结的记忆/技能索引）放前面，把每步变化的观察放最后，避免每次都在中间改变前缀；这条不依赖 pi-ai 支持 `cache_control` 也能让服务商的自动前缀缓存命中。
- 如果 pi-ai 暴露 Anthropic 的缓存标记，再学 Hermes 的「稳定前缀登记 + 边界断点」：由构建方登记稳定段，不在请求时解析文本。

### 4.4 暂不照搬

- 缓存时钟/路由学习的完整状态机：需要先把 provider 用量里的缓存读写 token 拿回来（pi-ai 是否暴露需核对），第一版只做稳定前缀排序。
- 微压缩、持久化压缩状态等 Hermes 特有的大工程，先做基础压缩再按评测决定是否补。

## 5. 验收清单

- 单测（错误分类）：每类错误样例 → 分类与动作（重试/回退/压缩/中止）；`Retry-After` 数值与 HTTP-date；抖动退避上下界。
- 单测（上下文预算）：超阈值时首尾保留、中段摘要、观察裁剪；当前画面/当前子目标绝不丢；摘要失败走降级路径。
- 单测（提示词稳定前缀）：同一运行相邻两步的提示词只有尾部不同（golden hash 对比）。
- 评测：M1 只读任务集开启前后对比步数、模型调用数、超时/失败率、费用；Guard 回归（13 条裁判对抗 + 守卫单测）不得退化。
