# agent 循环健壮性（P5）实现记录

> 依据：规格卡 `doc/research/hermes-agent/agent-loop-resilience.md`。目标：错误分类与重试、规划提示词预算裁剪、稳定前缀与上下文超限压缩重试。

## 已实现

| 部分 | 状态 | 落点 |
|---|---|---|
| 错误分类 | 完成 | `engine/src/models/errors.ts`：`classifyModelError` 按报错文本与超时分类（rate_limit / overloaded / server_error / timeout / auth / billing / model_not_found / context_overflow / content_policy / quota / truncated / unknown）；`parseRetryAfterMs` 解析 `Retry-After: N`、`retry-after: 1500ms`、`try again in 6m0s`、`resets in 4hr 5min`；`ModelResponse.errorKind` 带出类别 |
| 重试策略 | 完成 | `retryPolicy(role)`：守卫判定不重试；学习/进化角色 3 次重试、基线 1 秒、封顶 12 秒；其余角色 2 次、基线 500ms、封顶 6 秒。`retryDelayMs` 抖动指数退避，Retry-After 优先且封顶 30 秒。`ModelRouter` 集成：限流/过载/5xx/网络重试，累计成本与延迟、标记 `retried`；超时/鉴权/计费/内容策略/上下文超限/额度用尽/截断不重试（保持既有截断翻倍与超时不重试行为） |
| 提示词预算 | 完成 | `engine/src/models/prompt-budget.ts`：`describeElementsBudget` 超预算时按重要度（文字/描述、可点、输入框、启用/禁用态）裁剪元素并保留原下标与原顺序，注明省略数；`budgetJoin` 裁剪列表与已见文字并注明总数/省略数；`DEFAULT_PROMPT_BUDGET_CHARS=12000` |
| 规划提示词整合 | 完成 | `engine/src/models/planner.ts`：`ModelPlannerOptions.maxPromptChars`；`describe` 在预算内组装——元素/列表/历史逐级缩放（最多 6 轮），最后兜底裁元素；元素、已见文字、合并清单共用预算 |
| 稳定前缀 | 完成 | `describe` 把任务、子目标、完成标志、尝试次数、冻结的长期记忆放最前；用时、前台页、最近几步、反馈、屏幕元素排在后面；不同画面提示词的稳定前缀逐字一致 |
| 上下文超限压缩重试 | 完成 | `ModelPlanner.next`：收到 `context_overflow` 时把提示词预算减半重试一次（受 `retries` 上限约束），`ModelCalled.input_summary` 标出「上下文压缩后重试」；仍失败则如实结束本次尝试 |

## 验证

- 新增测试：`src/models/errors.test.ts`（分类 / Retry-After / 退避 / 路由重试策略 6 条）、`src/models/prompt-budget.test.ts`（元素与列表裁剪、预算上限、稳定前缀、上下文超限压缩重试 8 条）。
- `cd engine && pnpm test`：733 通过；`pnpm run typecheck` 通过。
- 既有测试全部保持通过（截断翻倍重试、超时不重试、额度用尽、API Key 脱敏等）。

## 未做 / 后续

- 未做 Hermes 的 prompt 缓存时钟 / 路由学习 / 稳定前缀登记表（依赖服务商用量里的缓存读写字段；当前只用「稳定内容在前」让自动前缀缓存命中）。
- 未做 LLM 中段摘要式压缩（Loop 的规划上下文按步组织，没有累积的长对话中段；预算裁剪是确定性的元素/列表/历史缩放）。
- 合并清单在超预算时会被截断（数列表任务在极端预算下清单不完整，已有注明省略数；如需保完整，可后续调高预算或改为逐页分批）。
- 错误分类基于报错文本而非 HTTP 状态码（pi 适配层没有透传状态码）。
