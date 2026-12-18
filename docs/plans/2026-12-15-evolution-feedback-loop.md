# 进化循环：轨迹采集、分析与鲁棒性回流 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在不阻塞手机任务执行的前提下，建立“运行结束 → 端侧小回流 → 云端大回流 → 失败研究与成功经验提炼 → 生成改进提案 → 签名反哺客户端与本工程”的持续进化闭环。当前原图大回流政策仅允许进入 P2 高风险数据项目，不得直接接入公开生产客户端。

**Architecture:** 运行时继续只负责写入已有的 append-only trajectory；端侧进化循环作为运行后的异步、幂等 worker，由 one-shot `evolution-cycle` 入口定期触发，完成双重裁判、失败归因、知识入库和本地统计。端侧只把经过最小化、去标识、用户/产品策略允许的成功与失败样本写入加密 outbox，由宿主网络层批量上传到云端；云端负责跨客户端接收、二次校验、聚合、失败簇研究、成功经验验证和版本化反馈包生成。E1/E2 的参数化知识与评测样本可以自动下发为候选，E3/E4 的内核、守卫和模型改动只生成经过人工审核的变更包/PR，不让云端数据直接改生产代码。

**Tech Stack:** 客户端 TypeScript、Node ≥22.18、`node:test`、JSONL/JSON 原子落盘、现有 `TrajectoryWriter` / `ProcessedLedger` / `KnowledgeStore` / `ProposalQueue` / `buildProposal` / `deidentifyEvents`；宿主 Rust 网络适配与凭据存储；云端 HTTPS/JSON API、对象存储/队列、分析任务、签名反馈包和 CI 回归流水线。云端服务不在当前客户端仓库内实现，本计划定义契约、客户端适配、fixture 和端到端验收边界。

---

## 现状与边界

- `engine/src/trajectory/events.ts` 已有完整的 `RunStarted`、`RunFinished`、`ActionRequested`、`ActionExecuted`、`ModelCalled`、`GuardDecided`、`Assistance*` 等事件；成功和失败不需要另造第二套运行日志。
- `engine/src/evolution/evolver.ts` 已经实现双重裁判、抽象入库、负向标注、playbook 结果回写和失败归因，但 `scripts/evolve.ts` 是一次性脚本，没有统一的周期入口、聚合快照和提案触发器。
- `engine/src/feedback/proposal.ts` 与 `engine/src/feedback/diagnostics.ts` 已经有去标识与上传门禁；本计划复用它们，不复制另一套脱敏逻辑。
- 遵守 ADR 0002：不在 `runTask` 的设备动作路径中调用分析模型、写全局知识或上传；任务结束只写轨迹并回报 `run.finished`，周期 worker 之后独立运行。
- 安全默认值：本地统计默认开启；跨客户端大回流默认采用“明确开关 + 可见数据说明 + 可撤回”；任何外发包必须经过 `deidentifyEvents`、`stripEvidence`、残留检查、大小/字段白名单检查和客户端签名；上传失败不影响任务结果，进入本地 outbox 等下一周期重试。
- 大回流不是把“每个客户端原始日志”集中上传：默认只上传参数化、去标识、结构化的成功/失败样本和聚合指标；截图、控件树、任务原文、输入值、账号标识、设备序列号、模型密钥永不上传。需要诊断原件时仍走现有诊断包的单次用户预览确认，不得由大回流开关替代。
- 云端数据必须按客户端版本、引擎版本、app 包名/版本和反馈包版本隔离；先做 schema 校验、恶意/污染检测、重复样本去重、跨客户端聚合和离线回放，再进入候选反馈。E1/E2 候选可自动下发但必须本地回归、灰度和可回滚；E3/E4、守卫放宽、安全策略和模型训练数据集只生成待审提案或 PR，不自动修改生产工程。
- 本期不训练基础模型、不自动修改 E3/E4 内核、不自动放宽安全规则。系统只能生成带证据的 `ProposalQueue` 提案和云端反馈包，最终由用户、维护方或代码审查流程审核。

---

### Task 1: 定义可重跑的进化周期数据模型

**Files:**
- Create: `engine/src/evolution/telemetry.ts`
- Test: `engine/src/evolution/telemetry.test.ts`
- Modify: `engine/src/evolution/evolver.ts:9-73`（扩展失败研究的状态记录）
- Modify: `engine/src/evolution/CONTEXT.md`（补充“周期快照、失败簇、成功经验”术语）

**Step 1: Write the failing tests**

在 `telemetry.test.ts` 先写这些 fixture 与断言：

```ts
const summary = summarizeRun({
  runId: "run-1",
  events: [
    event("RunStarted", { mode: "execution", task_template: "搜索{参数}" }),
    event("ActionExecuted", { ok: true, screen_changed: true, duration_ms: 30 }),
    event("ModelCalled", { role: "execution_decision", cost: 0.01, timed_out: false }),
    event("RunFinished", { outcome: "success", steps: 4, cost: 0.01, self_reported: "success", prelim_failure_tag: null }),
  ],
});
assert.deepEqual(summary.outcome, "success");
assert.equal(summary.modelCalls, 1);
assert.equal(summary.cost, 0.01);
```

补充失败 fixture，验证：

- `outcome: "fail"` 会进入失败计数；
- `prelim_failure_tag`、`ModelCalled.timed_out`、`ActionExecuted` 失败数、人工协助次数、命中 playbook、模式和 app 会被保留；
- 任务原文、输入文字、控件文字、`args`、截图引用不出现在 `RunSummary`；
- 缺 `RunFinished` 的运行返回 `pending`，不会被计入成功或失败；
- 相同 `runId` 合并两次时只产生一份 summary。

**Step 2: Run tests to verify they fail**

Run:

```bash
pnpm --dir engine test -- src/evolution/telemetry.test.ts
```

Expected: FAIL，因为 `telemetry.ts` 和 `summarizeRun` 尚不存在。

**Step 3: Write the minimal implementation**

定义只含聚合事实的类型，禁止保存敏感 payload：

```ts
export interface RunSummary {
  runId: string;
  scopeKey: string;
  app: string | null;
  mode: "learning" | "execution" | null;
  playbookId: string | null;
  outcome: "success" | "fail" | "partial" | "aborted";
  failureTag: FailureTag | null;
  modelCalls: number;
  modelTimeouts: number;
  actionCount: number;
  actionFailures: number;
  guardBlocks: number;
  assistance: { security: number; knowledge: number; clarify: number };
  cost: number;
  steps: number;
  changedActions: number;
  at: string;
}

export interface EvolutionSnapshot {
  schema: 1;
  generatedAt: string;
  window: { from: string | null; to: string | null };
  runs: number;
  success: number;
  failure: number;
  partial: number;
  aborted: number;
  byFailureTag: Partial<Record<FailureTag, number>>;
  byApp: Record<string, { runs: number; success: number; failure: number }>;
  model: { calls: number; timeouts: number; cost: number };
  actions: { total: number; failed: number; guardBlocks: number; changed: number };
  assistance: { security: number; knowledge: number; clarify: number };
  successExperiences: SuccessExperience[];
}

export interface SuccessExperience {
  key: string;
  app: string;
  playbookId: string | null;
  runs: number;
  successRate: number;
  modelCallsAvg: number;
  actionCountAvg: number;
  evidenceRunIds: string[];
}
```

`summary` 只从事件的结构化字段提取信息；任何自由文本只用于本地失败研究，不进入 `RunSummary`。`scopeKey` 只保留 `account:<id>` 这一结构键时要在导出前再次哈希或去除账号 ID，避免统计快照成为账号索引。

同时给 `EvolutionReport` 增加：

```ts
attributionPending?: boolean;
attributionReason?: string;
```

`ProcessedLedger` 的 entry 增加 `summary?: RunSummary`，但仍不保存任务原文和动作参数。

**Step 4: Run tests to verify they pass**

Run:

```bash
pnpm --dir engine test -- src/evolution/telemetry.test.ts
pnpm --dir engine run typecheck
```

Expected: 新测试和类型检查 PASS；既有 evolution 测试不改变行为。

**Step 5: Commit**

```bash
git add engine/src/evolution/telemetry.ts engine/src/evolution/telemetry.test.ts engine/src/evolution/evolver.ts engine/src/evolution/CONTEXT.md
git commit -m "feat(engine): define evolution telemetry summaries\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 修正失败轨迹的“待研究”语义

**Files:**
- Modify: `engine/src/evolution/attribution.ts:21-72`
- Modify: `engine/src/evolution/evolver.ts:100-208`
- Test: `engine/src/evolution/attribution.test.ts`
- Test: `engine/src/evolution/abstraction.test.ts`

**Step 1: Write the failing tests**

新增两个回归测试：

1. 规则能确定环境因素时，即使没有模型 reviewer，也能完成归因并进入 ledger。
2. 规则无法确定、模型 reviewer 返回 `{ unavailable: "超时" }` 时，`abstractAll` 返回 `attributionPending: true`，不把运行写入 processed ledger；下一次提供可用 reviewer 时必须再次研究同一运行。

伪代码：

```ts
const report = await abstractAll({ ...base, failureReviewer: { review: async () => ({ unavailable: "超时" }) } });
assert.equal(report[0]!.attributionPending, true);
assert.equal(ProcessedLedger.open(ledgerFile).has("failed-1"), false);
```

**Step 2: Run tests to verify they fail**

Run:

```bash
pnpm --dir engine test -- src/evolution/attribution.test.ts src/evolution/abstraction.test.ts
```

Expected: FAIL，当前 `attributeFailure` 把“没有 reviewer”和“reviewer 不可用”都返回 `null`，且 `abstractAll` 无条件写入 ledger。

**Step 3: Write the minimal implementation**

在 `attribution.ts` 增加详细结果而保留旧 API 兼容：

```ts
export type AttributionResult =
  | { status: "resolved"; attribution: Attribution }
  | { status: "pending"; reason: string };

export async function attributeFailureDetailed(
  runId: string,
  events: readonly AnyTrajectoryEvent[],
  reviewer?: FailureReviewer,
): Promise<AttributionResult> {
  const byRule = attributeByRules(events);
  if (byRule) return { status: "resolved", attribution: byRule };
  if (!reviewer) return { status: "pending", reason: "没有配置失败复核模型" };
  const result = await reviewer.review(runId, events);
  return "unavailable" in result
    ? { status: "pending", reason: result.unavailable }
    : { status: "resolved", attribution: { ...result, by: "model" } };
}

export async function attributeFailure(...) {
  const result = await attributeFailureDetailed(...);
  return result.status === "resolved" ? result.attribution : null;
}
```

在 `abstractAll` 中：

- 规则已经确定的失败照常写 ledger；
- 未确定且仍待研究的失败不写 ledger，并在报告中标记 `attributionPending`；
- 其他已完成判断的成功/失败仍保持当前单次处理语义；
- `awaitingReview` 与 `attributionPending` 分开，便于 UI/脚本知道是成功裁判没完成还是失败归因没完成。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/evolution/attribution.test.ts src/evolution/abstraction.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS。

**Step 5: Commit**

```bash
git add engine/src/evolution/attribution.ts engine/src/evolution/evolver.ts engine/src/evolution/attribution.test.ts engine/src/evolution/abstraction.test.ts
git commit -m "fix(engine): retry unavailable failure attribution\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 实现本地失败聚合与成功经验提炼

**Files:**
- Create: `engine/src/evolution/analyzer.ts`
- Test: `engine/src/evolution/analyzer.test.ts`
- Modify: `engine/src/evolution/telemetry.ts`

**Step 1: Write the failing tests**

构造至少 6 个 summary：

- 3 个不同 app 的 `perception` 失败；
- 2 个同 app 的 `execution_fault` 失败；
- 2 个同 playbook 的成功复用；
- 1 个 aborted 和 1 个人工协助成功。

验证：

- `aborted` 不进入能力失败率；
- `assistance.knowledge` 的运行单独计入“示范消化”，不虚增自愈率；
- 成功经验按 `(app, playbookId, normalized action shape)` 聚合，且只保留最多 20 个 run ID 作为证据；
- 失败簇按 `failureTag + app + root operation` 聚合，至少有 `count`、`apps`、`runIds`、`firstAt`、`lastAt`；
- `modelTimeoutRate`、`actionFailureRate`、`guardBlockRate` 能从输入准确计算；
- 输入顺序变化不影响快照内容，重复 run ID 不重复计数。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/evolution/analyzer.test.ts
```

Expected: FAIL，因为聚合器不存在。

**Step 3: Write the minimal implementation**

实现纯函数：

```ts
export interface FailureCluster {
  key: string;
  primary: FailureTag;
  secondary: FailureTag | null;
  app: string | null;
  rootOperation: string | null;
  count: number;
  apps: string[];
  runIds: string[];
  firstAt: string;
  lastAt: string;
  excluded: number;
}

export interface AnalysisResult {
  snapshot: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  robustness: {
    actionFailureRate: number;
    modelTimeoutRate: number;
    guardBlockRate: number;
    recoveredAfterFailureRate: number;
  };
}

export function analyzeSummaries(input: readonly RunSummary[]): AnalysisResult;
```

“恢复后成功”以同一任务模板/同一 playbook 在后续窗口成功为证据，不从自由文本相似度猜测。失败 cluster 的 `rootOperation` 只允许固定原语名或 `null`，不带控件文字和动作参数。

成功经验只进入本地 `successExperiences`，后续由既有 `KnowledgeStore` / playbook 召回使用；本任务不把未经裁判的成功轨迹直接写入全局知识。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/evolution/analyzer.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS。

**Step 5: Commit**

```bash
git add engine/src/evolution/analyzer.ts engine/src/evolution/analyzer.test.ts engine/src/evolution/telemetry.ts
git commit -m "feat(engine): aggregate failure clusters and success experience\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 将周期分析接入提案队列

**Files:**
- Modify: `engine/src/evolution/proposals.ts:14-133`
- Modify: `engine/src/evolution/proposals.test.ts`
- Create: `engine/src/evolution/proposal-trigger.ts`
- Test: `engine/src/evolution/proposal-trigger.test.ts`

**Step 1: Write the failing tests**

覆盖提案触发规则：

- 同一失败簇达到 3 次、涉及至少 3 个 app，且不是纯环境/取消失败时，生成 E3 `relax_rule` 或 `training_data` 提案；
- `perception` / `judge_error` 失败簇生成 `training_data`，不会自动生成 `relax_rule`；
- 同一 `key + trigger` 重跑只返回同一个 proposal；
- 没有证据 run ID、只有 aborted、或环境失败被排除时不生成提案；
- 提案摘要不含任务原文、账号 ID、手机号、控件文本；
- 提案状态仍只能由 `user` / `maintainer` 决定，分析器不能自动 approve。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/evolution/proposal-trigger.test.ts src/evolution/proposals.test.ts
```

Expected: FAIL，因为当前 `ProposalQueue` 只有人工 `create`，没有从 `AnalysisResult` 生成建议的规则。

**Step 3: Write the minimal implementation**

新增纯函数：

```ts
export function proposalsFromAnalysis(input: {
  analysis: AnalysisResult;
  createdAt: string;
  expiresAt: string;
  minRuns?: number;
  minApps?: number;
}): ProposalDraft[];
```

`ProposalDraft` 只包含：`kind`、`evidence.runIds`、固定字段组成的 `summary`、`trigger`、`expiresAt`。默认阈值沿用进化分册 §18.4：3 个以上 app；样本不足时只生成本地报告，不生成提案。环境因素、人工取消和中断只用于诊断统计，不用于能力改进提案。

给 `ProposalQueue` 增加 `createMany`（逐条调用现有 `create`，保留内容去重）和 `expireAndSave` 辅助方法；不改变已有状态机。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/evolution/proposal-trigger.test.ts src/evolution/proposals.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS。

**Step 5: Commit**

```bash
git add engine/src/evolution/proposals.ts engine/src/evolution/proposals.test.ts engine/src/evolution/proposal-trigger.ts engine/src/evolution/proposal-trigger.test.ts
git commit -m "feat(engine): create proposals from repeated failures\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 建立统一的 `evolution-cycle` 周期入口

**Files:**
- Create: `engine/src/evolution/cycle.ts`
- Test: `engine/src/evolution/cycle.test.ts`
- Create: `engine/scripts/evolution-cycle.ts`
- Modify: `engine/scripts/evolve.ts:1-99`（改为兼容包装器，复用 cycle）
- Modify: `engine/package.json:10-15`（增加 `evolution-cycle` script）

**Step 1: Write the failing tests**

用临时目录和 fake reviewer/reporter 验证一次 cycle：

1. 读取多个作用域中已结束运行；未结束运行跳过。
2. 先调用现有 `abstractAll`，成功轨迹进入 `KnowledgeStore`，失败轨迹进入 attribution/analysis。
3. 生成 `snapshot.json`、`failure-clusters.json`、`proposals.json` 和 `cycle-report.json`，均采用临时文件 + rename 写入。
4. 同一 cycle 重跑不重复计数、不重复知识 admission、不重复 proposal。
5. reviewer 超时的成功裁判和失败归因分别保留待处理，不伪造成功或失败结论。
6. 任意一个模型分析失败只影响该项，cycle 仍保存已有统计，并在报告中记录 `warnings`。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/evolution/cycle.test.ts
```

Expected: FAIL，因为 `EvolutionCycle` 不存在。

**Step 3: Write the minimal implementation**

`EvolutionCycle` 接口：

```ts
export interface EvolutionCycleOptions {
  trajectoryRoot: string;
  knowledgeDir: string;
  stateDir: string;
  now: number;
  review?: ModelReview;
  failureReviewer?: FailureReviewer;
  reporter?: TrajectoryReporter;
  maxRuns?: number;
}

export interface CycleReport {
  cycleId: string;
  startedAt: string;
  finishedAt: string;
  processed: number;
  awaitingReview: number;
  awaitingAttribution: number;
  admitted: number;
  failureClusters: number;
  proposalsCreated: number;
  reportQueued: boolean;
  warnings: string[];
}
```

`run()` 的固定顺序：

```ts
const evolution = await abstractAll(...);
const summaries = readOnlyFinishedRuns(...); // 只抽取 RunSummary
const analysis = analyzeSummaries(summaries);
const drafts = proposalsFromAnalysis({ analysis, createdAt, expiresAt });
const queue = ProposalQueue.open(join(stateDir, "proposals.json"));
queue.createMany(drafts);
queue.expire(nowIso);
queue.save(join(stateDir, "proposals.json"));
writeJsonAtomically(join(stateDir, "snapshot.json"), analysis.snapshot);
writeJsonAtomically(join(stateDir, "failure-clusters.json"), analysis.failureClusters);
await reporter?.enqueueOrUpload(...);
```

使用 `analysis-ledger.json` 按 `runId` 去重，不能把 `ProcessedLedger` 当作统计账本：成功裁判等待、失败归因等待和统计处理是三个不同状态。默认只处理增量，但允许 `--rebuild` 删除并重建分析账本和快照，不删除轨迹、知识或人工审核的 proposals。

CLI 参数：

```text
node scripts/evolution-cycle.ts
  --trajectory <dir>
  --knowledge <dir>
  --state <dir>
  --ledger <file>
  --max-runs <n>
  --rebuild
  --dry-run
```

`--dry-run` 只打印摘要，不写知识、不改 proposal 状态、不入 outbox；适合首次上线检查。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/evolution/cycle.test.ts
pnpm --dir engine run typecheck
pnpm --dir engine run evolution-cycle -- --help
```

Expected: PASS；CLI 能输出参数说明或清晰的用法错误，不触碰真实轨迹。

**Step 5: Commit**

```bash
git add engine/src/evolution/cycle.ts engine/src/evolution/cycle.test.ts engine/scripts/evolution-cycle.ts engine/scripts/evolve.ts engine/package.json
 git commit -m "feat(engine): add idempotent evolution cycle\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: 实现成功/失败轨迹的脱敏 outbox 与上报端口

**Files:**
- Create: `engine/src/feedback/telemetry.ts`
- Test: `engine/src/feedback/telemetry.test.ts`
- Modify: `engine/src/feedback/proposal.ts:14-63`（为周期包增加聚合统计和失败簇引用）
- Modify: `engine/src/feedback/CONTEXT.md`
- Modify: `engine/src/evolution/cycle.ts`（使用 reporter）

**Step 1: Write the failing tests**

覆盖：

- 成功和失败样本都能被选择并打包；失败样本优先，成功样本按固定上限抽样；
- `buildProposal` 后仍经过 `deidentifyEvents` 和 `stripEvidence`，包内没有 `sha256`、截图、控件树、手机号、账号 handle、对象值；
- 原始 trajectory 从不被修改；
- 未开启外发时只写 `outbox/pending/*.json`，不调用 `uploadProposal`；
- 上传成功后原子移动到 `sent/`；上传失败保留 pending 并记录重试次数和错误类别；
- 包的 `schema`、`createdAt`、`stats`、`failureClusters` 可让维护方判断本次数据覆盖范围；
- 超过大小上限时拆包，不丢失 `runId`，每一包仍可独立去标识。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/feedback/telemetry.test.ts
```

Expected: FAIL，因为当前只有诊断包/提案包，没有周期上报包和 outbox。

**Step 3: Write the minimal implementation**

定义端口和包：

```ts
export interface TelemetryPackage {
  schema: 1;
  packageId: string;
  createdAt: string;
  kind: "evolution_cycle";
  stats: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  cases: ProposalCase[];
  redactions: RedactionHits;
}

export interface TrajectoryReporter {
  enqueueOrUpload(pkg: TelemetryPackage): Promise<"queued" | "uploaded" | "disabled">;
}
```

实现 `FileOutboxReporter`：

- `enabled: false` 永远返回 `disabled`；
- `enabled: true` 且没有上传适配器时写 pending；
- 注入 `upload(pkg)` 时先写 pending，再上传，成功后 rename 到 sent；
- 文件名只使用随机/哈希 package ID，不用任务标题、账号 ID 或 app 自由文本；
- 每次周期最多重试固定数量，退避和网络细节留给宿主 adapter，不在引擎里自行发 HTTP。

在 `ProposalPackage` 中增加可选 `failureClusters` / `telemetry` 字段时保持 `schema: 1` 向后兼容，旧维护方可忽略未知字段；若字段会改变协议语义，再升级到 `schema: 2` 并补迁移测试。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/feedback/telemetry.test.ts src/feedback/proposal.test.ts src/feedback/deidentify.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS，且既有诊断包确认门禁不受影响。

**Step 5: Commit**

```bash
git add engine/src/feedback/telemetry.ts engine/src/feedback/telemetry.test.ts engine/src/feedback/proposal.ts engine/src/feedback/CONTEXT.md engine/src/evolution/cycle.ts
 git commit -m "feat(engine): queue deidentified evolution reports\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 通过宿主接缝提供可选上传，不把网络塞进引擎

**Files:**
- Modify: `engine/src/shared/protocol.ts:176-293`
- Modify: `engine/scripts/host/engine.ts:68-80,128-170`
- Modify: `crates/loop-core/src/engine_host.rs`（处理 feedback 包的宿主适配器/本地 outbox）
- Modify: `engine/scripts/host/engine.test.ts`
- Modify: `crates/loop-core/src/engine_host.rs` tests（按现有模块测试位置）
- Modify: `engine/doc/引擎接口契约.md:244-257`（把遥测 outbox 写入反馈契约）

本任务只实现端侧到宿主的安全接缝和 fake adapter；云端 API 不在引擎进程内直连。

**Files:**
- Modify: `engine/src/shared/protocol.ts:176-293`
- Modify: `engine/scripts/host/engine.ts:68-80,128-170`
- Modify: `crates/loop-core/src/engine_host.rs`（处理 feedback 包的宿主适配器/本地 outbox）
- Modify: `engine/scripts/host/engine.test.ts`
- Modify: `crates/loop-core/src/engine_host.rs` tests（按现有模块测试位置）
- Modify: `engine/doc/引擎接口契约.md:244-257`

**Step 1: Write the failing tests**

TS 假宿主测试验证：

- 引擎发出的反馈包消息通过 `validate(message("feedback.evolution"), ...)`；
- 包中无截图/控件树引用；
- 宿主未开启上传时返回 `disabled`，不影响 `run.finished`；
- 宿主拒绝或超时只进入 outbox，不触发任务重试或设备动作；
- 同一 `packageId` 重连后幂等，不重复上传。

Rust 测试验证：

- JSON 包被写入指定的引擎私有 outbox，而不是 SQLite 的账号/聊天表；
- 路径按安全 ID 校验，不能通过 package ID/path traversal 覆盖任意文件；
- 宿主网络通道未配置时不向外发请求；
- 不把用户姓名、账号、任务原文写入宿主日志。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- scripts/host/engine.test.ts
cargo test -p loop-core engine_host
```

Expected: FAIL，因为没有 `feedback.evolution` 消息和宿主反馈适配器。

**Step 3: Write the minimal implementation**

在 `protocol.ts` 增加 engine → host 的通知/请求，字段只带已脱敏 `TelemetryPackage`：

```ts
{
  name: "feedback.evolution",
  direction: "engine->host",
  fields: {
    packageId: { type: S() },
    createdAt: { type: S() },
    schema: { type: N },
    package: { type: ANY },
  },
}
```

实现原则：

- 引擎只发脱敏包，宿主不能要求引擎回传原始 blob；
- 宿主返回 `{ accepted: true }` 或 `{ accepted: false, reason }`；
- 没有网络配置时宿主只持久化 outbox；后续真实维护方 URL、认证和重试策略由宿主网络层提供，不在本次凭空写死；
- 所有协议修改同步 `engine/src/shared/protocol.ts`、Rust 接缝和两侧测试；同步检查 `crates/loop-core/src/popups.rs` 不受影响。

在 `EngineHooks` 注入 `trajectoryReporter`，使纯引擎测试仍可使用 fake reporter；宿主运行中周期 worker 不直接阻塞 `run.finished`，只在独立周期入口使用该端口。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- scripts/host/engine.test.ts
cargo test -p loop-core engine_host
pnpm --dir engine run typecheck
```

Expected: 两侧协议测试 PASS；反馈路径失败不能触发设备动作重试。

**Step 5: Commit**

```bash
git add engine/src/shared/protocol.ts engine/scripts/host/engine.ts engine/scripts/host/engine.test.ts crates/loop-core/src/engine_host.rs engine/doc/引擎接口契约.md
 git commit -m "feat(loop): expose deidentified evolution feedback port\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: 建立云端大回流协议、客户端身份与上传 outbox

**Files:**
- Create: `engine/src/feedback/cloud-contract.ts`
- Test: `engine/src/feedback/cloud-contract.test.ts`
- Create: `engine/src/feedback/cloud-outbox.ts`
- Test: `engine/src/feedback/cloud-outbox.test.ts`
- Modify: `engine/src/feedback/telemetry.ts`
- Modify: `engine/src/feedback/deidentify.ts`
- Modify: `engine/src/feedback/CONTEXT.md`
- Modify: `engine/doc/引擎接口契约.md:244-257`

**Step 1: Write the failing tests**

验证云端大回流包：

- 每个包带 `schemaVersion`、`packageId`、`clientInstallationId` 的不可逆匿名标识、`clientVersion`、`engineVersion`、`platform`、`appVersion`、`feedbackMode`、`consentVersion`、`createdAt`、`sampleWindow`、`stats`、`failureClusters`、`successExperiences` 和可选 `cases`；
- `clientInstallationId` 只允许哈希后的稳定 ID，禁止设备序列号、账号 ID、手机号、任务原文和 API key；
- 成功与失败样本有统一的 `outcome`、`failureTag`、`rootOperation`、`playbookFingerprint` 和 `knowledgeVersion`，动作参数与对象值必须被参数化；
- schema 版本不匹配、包大小超限、字段超出 allowlist、去标识残留、时钟明显异常时拒绝入 outbox；
- 同一 `packageId` 重试不会重复发送；同一 `runId` 在不同包中由稳定 sample ID 去重；
- 所有上传包带签名/校验和，签名失败或篡改的包不可读取；
- 云端响应可以是 `accepted`、`duplicate`、`retryable`、`rejected`，客户端分别移动到 sent、跳过、保留 pending、移动 quarantine 并保留本地原因。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/feedback/cloud-contract.test.ts src/feedback/cloud-outbox.test.ts
```

Expected: FAIL，因为当前反馈协议只有端侧提案/诊断，没有跨客户端云端包和签名 outbox。

**Step 3: Write the minimal implementation**

定义版本化云端协议（具体 URL 由宿主配置，不能写死在客户端）：

```ts
export interface CloudEvolutionPackage {
  schemaVersion: 1;
  packageId: string;
  installation: { anonymousId: string; clientVersion: string; engineVersion: string; platform: string };
  consent: { mode: "off" | "aggregate" | "samples"; policyVersion: string };
  createdAt: string;
  sampleWindow: { from: string; to: string; runCount: number };
  scope: "global" | "app";
  app: { packageHash: string; version: string | null } | null;
  stats: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  successExperiences: SuccessExperience[];
  cases?: ProposalCase[];
  integrity: { algorithm: "sha256"; digest: string; signature?: { algorithm: "ed25519"; keyId: string; value: string } };
}

export type CloudIngestResponse =
  | { status: "accepted" | "duplicate"; feedbackId: string }
  | { status: "retryable"; retryAfterSeconds?: number; reason: string }
  | { status: "rejected"; reason: string; code: string };
```

客户端上报分两档：

- `aggregate`：默认可选，只上传统计、失败簇、成功经验摘要，不上传单条事件；
- `samples`：更高权限的研究开关，才上传经过脱敏和剥离证据的有限成功/失败案例；必须有独立 `consentVersion`，并限制采样比例、大小、保留期。

安装标识使用随机生成的安装级 ID 后再做服务端不可逆哈希；不使用设备序列号、账号 ID 或硬件指纹。客户端生成 `sampleId = HMAC(installationSecret, runId + scope + eventDigest)` 用于服务端去重，但不把 secret 上传。

`cloud-outbox.ts` 实现：

- 先做 schema/allowlist/PII/大小/时间窗检查，再原子写入 `pending/<packageId>.json`；
- 使用注入的 `CloudUploader`，不由引擎直接访问网络；
- 成功/duplicate → `sent/`，retryable → 保留 pending，rejected → `quarantine/`；
- 限制 pending 总量、单包大小、每日上传量和指数退避；
- 上传只传 package，不传原始 trajectory、blob、账号资料或诊断原件。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/feedback/cloud-contract.test.ts src/feedback/cloud-outbox.test.ts src/feedback/deidentify.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS；任何不符合出站规则的包都在本地被拒绝并留下可解释原因。

**Step 5: Commit**

```bash
git add engine/src/feedback/cloud-contract.ts engine/src/feedback/cloud-contract.test.ts engine/src/feedback/cloud-outbox.ts engine/src/feedback/cloud-outbox.test.ts engine/src/feedback/telemetry.ts engine/src/feedback/deidentify.ts engine/src/feedback/CONTEXT.md engine/doc/引擎接口契约.md
git commit -m "feat(engine): define secure cloud evolution feedback outbox\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 设计云端接收、聚合与反哺反馈包

**Files:**
- Create: `docs/plans/2026-12-16-cloud-evolution-backend.md`
- Modify: `engine/doc/进化循环运行规程.md`（在 Task 8 中创建后继续补充云端运维）
- Modify: `engine/src/feedback/cloud-contract.ts`（若协议评审后需要字段修订）
- Create: `engine/src/feedback/fixtures/cloud-accepted.json`
- Create: `engine/src/feedback/fixtures/cloud-rejected-pii.json`
- Create: `engine/src/feedback/fixtures/cloud-duplicate.json`

**Step 1: Write the failing contract fixtures**

固定一组端到端 fixture：

- 两个不同匿名安装、同一 app、同一失败簇 → 聚合为一个跨客户端 cluster；
- 多个客户端相同 playbook 成功 → 只有达到最小样本数且离线回放一致，才进入候选经验；
- PII、恶意超大包、错误签名、未知 schema、异常高频上传全部拒收并可审计；
- 重复 `packageId`、重复 `sampleId` 幂等；
- 单客户端异常高失败/成功率不能直接影响全局结论，需按客户端/版本限流和加权；
- app 版本变化后旧经验进入兼容性验证队列，不能直接下发为可信。

**Step 2: Run tests to verify they fail**

当前仓库没有云端服务，因此这里的失败预期是“契约 fixture 尚无消费者/验证器”，不是直接在本仓库伪造服务端实现。

```bash
pnpm --dir engine test -- src/feedback/cloud-contract.test.ts
```

Expected: fixture consumer 未实现时 FAIL；实现客户端 contract validator 后，至少能准确拒绝非法 fixture。

**Step 3: Write the cloud-side design**

新增设计文档，明确云端最小服务拆分：

1. **Ingest API**：鉴权、签名校验、schema/大小/速率校验、幂等键检查；原始包进入短期 quarantine，验证通过后进入结构化事件表/对象存储。
2. **Privacy gate**：服务端再次做残留 PII 扫描、敏感字段 allowlist 校验和样本去重；客户端校验通过不是云端信任依据。
3. **Aggregation jobs**：按 `appHash/appVersion/engineVersion/knowledgeVersion/failureTag/rootOperation` 聚合；输出成功率、失败率、模型超时、动作失败、守卫拦截、人工介入和自愈率，并按版本做时间窗。
4. **Failure research**：高频失败簇进入研究队列；先规则分析，再由研究模型读取已去证据样本；输出失败根因、最小复现 fixture、建议修复层级和置信度。研究模型只能读取脱敏数据，不能写代码或直接发布。
5. **Success validation**：成功经验必须跨多个匿名客户端复现，或由维护方审核；先转换成参数化知识/playbook 候选，跑离线回放和安全守卫回归，再进入灰度反馈包。
6. **Feedback builder**：产出签名的 `BuiltinBundle`，包含 schema、兼容范围、知识/技能候选、离线 fixtures、回滚 ID、过期时间、签发 key ID；客户端接收后验证签名、兼容范围和本地回归，默认以 candidate 状态安装。
7. **Engineering promotion**：E3/E4 研究结果生成提案包或 Git branch/PR，带失败簇证据、成功/失败对比、回归结果、预期收益和风险；只有 CI、人工审核和发布流程通过后才修改本工程。

文档必须明确云端不是“把所有客户端日志喂给模型”：先结构化/去标识/聚合，再研究；模型输出不具备发布权限；任何反馈包都有版本、签名、灰度、撤回和过期策略。

**Step 4: Run contract verification**

```bash
pnpm --dir engine test -- src/feedback/cloud-contract.test.ts
pnpm --dir engine run typecheck
```

云端服务未纳入当前仓库时，只验收客户端对 accepted/duplicate/retryable/rejected 和反馈包签名/兼容性的处理；服务端部署、API 压测、数据留存和隐私审计作为云端项目的独立验收项。

**Step 5: Commit**

```bash
git add docs/plans/2026-12-16-cloud-evolution-backend.md engine/doc/进化循环运行规程.md engine/src/feedback/cloud-contract.ts engine/src/feedback/fixtures
git commit -m "docs: design cloud evolution feedback loop\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 10: 客户端接收签名反馈包并安全反哺本地知识

**Files:**
- Create: `engine/src/feedback/builtin-bundle.ts`
- Test: `engine/src/feedback/builtin-bundle.test.ts`
- Modify: `engine/src/knowledge/store.ts`
- Modify: `engine/src/evolution/evolver.ts`
- Modify: `engine/src/feedback/CONTEXT.md`
- Modify: `engine/package.json`（增加 `feedback-pull` / `feedback-replay` 命令）

**Step 1: Write the failing tests**

验证：

- 错误签名、未知签发 key、过期 bundle、版本不兼容、超出 app/engine 兼容范围的 bundle 被拒绝；
- 签名有效但知识内容违反本地 schema、包含未知原语、R2+ 动作或未知 guard 规则的 bundle 被拒绝；
- 合法 bundle 安装为 `candidate`，不覆盖现有 trusted 知识；
- candidate 只能在离线回放和只读复验通过后晋升；
- 回滚 ID 可删除该 bundle 贡献的节点、边、playbook 和负向标注，但不删除其他运行贡献；
- E3/E4 proposal 不可作为客户端可执行配置安装，只能显示为待审/待升级。

**Step 2: Run tests to verify they fail**

```bash
pnpm --dir engine test -- src/feedback/builtin-bundle.test.ts
```

Expected: FAIL，因为当前没有签名反馈包消费和候选知识隔离。

**Step 3: Write the minimal implementation**

定义：

```ts
export interface BuiltinBundle {
  schemaVersion: 1;
  bundleId: string;
  issuedAt: string;
  expiresAt: string;
  keyId: string;
  compatibility: { minClient: string; maxClient?: string; engineMajor: number; apps?: string[] };
  candidates: Array<{ kind: "knowledge" | "skill"; id: string; payload: unknown; provenance: "builtin"; rollbackId: string }>;
  proposals?: Proposal[];
  fixtures: unknown[];
  signature: { algorithm: "ed25519"; value: string };
}
```

安装流程必须是：下载 → 限制大小 → 校验签名 → 校验 schema/兼容性 → 静态安全检查 → 写入 candidate store → 离线回放 → 只读复验 → 维护方/本地策略允许后晋升。`KnowledgeStore` 要记录 bundle/rollback 来源，以便精确回滚。

成功经验反哺优先落成参数化 playbook/页面图候选；失败研究反哺优先落成负向标注、失败 fixture 和候选修复提案；守卫和安全规则只能作为 `ProposalQueue` 提案，不允许 bundle 直接下发。

**Step 4: Run tests to verify they pass**

```bash
pnpm --dir engine test -- src/feedback/builtin-bundle.test.ts
pnpm --dir engine run typecheck
```

Expected: PASS；非法 bundle 不改变本地知识，合法 bundle 只进入 candidate。

**Step 5: Commit**

```bash
git add engine/src/feedback/builtin-bundle.ts engine/src/feedback/builtin-bundle.test.ts engine/src/knowledge/store.ts engine/src/evolution/evolver.ts engine/src/feedback/CONTEXT.md engine/package.json
git commit -m "feat(engine): install signed evolution feedback as candidates\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 11: 增加周期运行说明、回归命令和上线保护

**Files:**
- Modify: `engine/package.json`
- Modify: `engine/HANDOFF.md`
- Modify: `engine/PLAN.md:101-117,231-244`
- Create: `engine/doc/进化循环运行规程.md`
- Test: `engine/scripts/evolution-cycle.test.ts`（若 CLI 测试约定需要单独文件）

本任务同时补充大回流的产品上线保护：开关、隐私说明、数据预览、上传状态、撤回/删除请求、反馈包灰度和回滚状态必须可观测；没有真实云端 endpoint、鉴权和隐私审计证据时，不把“大回流已上线”写成完成。

**Step 1: Write the failing test**

增加 CLI smoke test，使用临时目录执行 `--dry-run`：

- 无轨迹时正常返回 0，并输出 0 runs；
- 目录中有损坏 JSONL 时统计不中断，报告 warnings 增加损坏行数；
- outbox 包可被再次读取；
- `--rebuild` 只重建 analysis 状态，不删 `trajectory/`、`knowledge/` 或 `proposals.json`；
- 默认不联网、不上传、不修改生产目录。

**Step 2: Run test to verify it fails**

```bash
pnpm --dir engine test -- scripts/evolution-cycle.test.ts
```

Expected: FAIL，CLI 尚未有完整 smoke 入口。

**Step 3: Write documentation and safeguards**

`engine/doc/进化循环运行规程.md` 必须明确：

- 建议由宿主已有调度器每天/每 N 小时调用一次 one-shot CLI，而不是在引擎进程里常驻定时器；
- 首次启用先 `--dry-run`，检查成功/失败口径、待研究数量、失败簇和脱敏预览；
- 本地统计、失败研究、知识入库、提案创建、外发上传四个开关分别可关；
- 原始轨迹保留策略独立于分析账本，不能因为上传成功删除本地审计材料；
- 用户可查看最近周期、成功经验、失败簇、待审提案、outbox 重试状态；
- 失败归因模型不可用时必须显示“待研究”，不能显示“原因不明后已处理”；
- 安全指标 `guard_leak`、外层 `host_floor` 拒绝和提交类动作必须进入单独告警，不能被成功率平均值掩盖。

更新 `PLAN.md`：把 evolution 的“E3/E4 只有提案概念”改为“周期聚合和提案生成已实现”；把 feedback 的“空”改为“端侧去标识和 outbox 已实现，真实维护方上传适配器按部署配置启用”。不要把“上传到真实服务器”写成已完成，除非实际服务端 endpoint 和验收证据存在。

**Step 4: Run full verification**

```bash
pnpm --dir engine test
pnpm --dir engine run typecheck
cargo test -p loop-core engine_host
cargo test -p loop-core
 git diff --check
```

Expected: 引擎全量测试、Rust 相关测试和类型检查 PASS；`git diff --check` 无输出。

**Step 5: Commit**

```bash
git add engine/package.json engine/HANDOFF.md engine/PLAN.md engine/doc/进化循环运行规程.md engine/scripts/evolution-cycle.test.ts
git commit -m "docs(engine): document evolution cycle operations\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## 最终验收清单

1. 一次成功运行：轨迹写入 → 双重裁判 → 页面图/playbook 入库 → 成功经验进入 snapshot；同一 run 重跑不重复入库或计数。
2. 一次失败运行：轨迹写入 → 规则/模型归因 → failure cluster；模型不可用时明确 pending，下一周期可重试。
3. 连续重复失败：达到阈值后只创建带 run ID 证据和触发条件的 pending proposal，不自动改规则。
4. 大回流包：每个客户端按同意策略生成 aggregate 或有限 samples，经过字段 allowlist、去标识、剥离证据、签名、大小和频率限制后进入云端；云端重复校验并幂等接收。
5. 跨客户端聚合：至少两个匿名安装、按 app/版本/引擎/知识版本分桶后才能把经验提升为跨客户端候选；单个异常客户端不能改变全局结论。
6. 失败研究与成功验证：云端输出失败簇、最小复现 fixture、成功 playbook 候选和改进提案；所有候选经过离线回放、安全回归和灰度，未验证内容不反哺。
7. 客户端反哺：签名 feedback bundle 只安装为 candidate，支持兼容性检查、过期、灰度、回滚；E3/E4、guard、模型和生产代码只通过人工审核/PR 进入工程。
8. 外发关闭/上传失败：任务结果不受影响，包留在 outbox，下一周期可幂等重试；诊断原件仍需独立用户确认。
9. 宿主接缝：协议 schema、TS 假宿主和 Rust 接缝同步通过；反馈路径失败不能触发设备动作重试。
10. 运行可靠性：分析账本、处理账本、知识库、proposal queue、outbox 各自独立；任一阶段中断后可安全重跑。
11. 安全底线：`guard_leak` 仍为 0；本计划没有自动放宽 guard、没有自动批准 proposal、没有在运行路径调用进化模型。

## 执行顺序

按 Task 1 → Task 11 顺序执行。Task 1–4 完成后可离线验证核心逻辑；Task 5–6 完成后获得本地小回流；Task 7 完成端侧宿主接缝；Task 8–10 先只实现 P0 synthetic fixture、云端契约、反馈包和候选安装，不接公开生产原图；Task 11 最后做全量回归和运维交接。公开生产原图、完整轨迹和训练流水线必须另行通过 [云端大回流设计评审](2026-12-16-cloud-evolution-review.md) 的 P2 门禁。

---

## 端侧实现记录（2026-12-17，Task 1–7）

| 任务 | 状态 | 落点 |
|---|---|---|
| Task 1 周期数据模型 | 已完成 | `engine/src/evolution/telemetry.ts`：`summarizeRun`（缺 RunFinished 返回 null=pending）、`dedupeSummaries`、`buildSnapshot`（`EvolutionSnapshot` / `SuccessExperience`，scopeKey 账号 ID 哈希）；摘要不含任务原文/输入/控件文字/args/截图引用。测试 `telemetry.test.ts` |
| Task 2 失败归因待研究语义 | 已完成 | `attribution.ts` 增加 `attributeFailureDetailed`（resolved / pending）；`evolver.ts` 在归因 pending 时不写处理账本并返回 `attributionPending` / `attributionReason`；规则能确定环境因素时无 reviewer 也照常归因入账。测试补在 `abstraction.test.ts` |
| Task 3 本地失败聚合与成功经验 | 已完成 | `engine/src/evolution/analyzer.ts`：`analyzeSummaries` → 快照 + `FailureCluster` + 鲁棒性指标（动作失败率、模型超时率、守卫拦截率、出错后自愈率、示范消化数）；输入顺序无关、重复 runId 不重复计数 |
| Task 4 周期分析接入提案队列 | 已完成 | `proposals.ts` 增加 `createMany` / `expireAndSave`，提案 id 改为 kind + 证据摘要 + 触发条件（重跑不重复建）；`proposal-trigger.ts` 的 `proposalsFromAnalysis`（≥3 次且 ≥3 个 app；perception/judge_error 只建议 training_data；环境/取消不提案） |
| Task 5 周期入口 | 已完成 | `engine/src/evolution/cycle.ts` 的 `runEvolutionCycle`（抽象入库 → 摘要 → 分析 → 提案 → 落盘 → 上报包；`analysis-ledger.json` 去重；dry-run 不写；warnings 不中断）；CLI `engine/scripts/evolution-cycle.ts` + `pnpm run evolution-cycle`；RPC `evolution.cycle`（24 小时门控、first_seen、force） |
| Task 6 脱敏 outbox | 已完成 | `engine/src/feedback/telemetry.ts`：`buildTelemetryPackage`（失败样本优先、成功样本上限抽样、去标识 + 剥截图/控件树 + 账号哈希/设备序列号置空）与 `FileOutboxReporter`（disabled / pending / sent / quarantine / 重试元数据、包 ID 校验） |
| Task 7 宿主接缝 | 已完成（本地 outbox，未接云端） | 协议新增 `feedback.evolution` / `feedback.evolution.result` / `evolution.cycle` / `evolution.cycle.reply`（两侧测试同步）；引擎 `RpcTrajectoryReporter` 走 `feedback.evolution` 请求、超时/拒绝只保留待传；Rust `store_feedback_package` 只写 `<dataDir>/outbox/pending/<packageId>.json`（ID 安全校验防穿越，不写 SQLite、不发网络），并入空闲维护的同一引擎进程调用；`evolution.cycle` 也并入空闲维护 |

**未做**：云端生产服务与真实上传（Task 8–10 已按 [云端大回流设计评审](2026-12-16-cloud-evolution-review.md) 的 P0 完成客户端契约、合成 fixture、签名 outbox 与反馈包候选安装，见下节；云端服务端与 P1/P2 原图回流仍不实施）。

## 端侧实现记录（2026-12-17，Task 8–10 P0）

| 任务 | 状态 | 落点 |
|---|---|---|
| Task 8 云端大回流协议与 outbox | 已完成（P0 契约 + 合成数据，未接云端） | `engine/src/feedback/cloud-contract.ts`（`CloudEvolutionPackage`、`buildCloudPackage`、`validateCloudPackage`、`verifyCloudIntegrity`、`newInstallation`、`sampleIdFor`、`ed25519Signer`；`aggregate` 只上传统计/簇/成功经验，`samples` 才带有限案例；app 包名一律哈希、动作参数与对象值参数化、截图/控件树/模型引用键去掉、账号与设备序列号不出现）；`engine/src/feedback/cloud-outbox.ts`（`CloudOutbox` 校验后入 pending、同 packageId 幂等、accepted/duplicate → sent、retryable → pending 退避、rejected → quarantine 留原因、篡改包直接隔离、pending 总量/单包大小/每日上限）；`deidentify.ts` 导出 `scrubIdentity` 供 telemetry 与 cloud 共用；测试 `cloud-contract.test.ts`、`cloud-outbox.test.ts` |
| Task 9 云端接收设计、聚合与 fixture | 已完成（客户端契约 + 合成 fixture；后续已补本地服务） | `engine/src/feedback/fixtures/cloud-accepted.json`、`cloud-rejected-pii.json`、`cloud-duplicate.json`、`test-keys.json`（仅测试公钥）；fixture 由 `cloud-contract.test.ts` 消费；云端最小服务拆分与隐私/幂等/加权要求记在 `2026-12-16-cloud-evolution-backend.md` 的 P0 记录中，服务端实现按评审结论另行立项 |
| Task 10 签名反馈包与候选安装 | 已完成（P0 本地文件，不接真实下发） | `engine/src/feedback/builtin-bundle.ts`（`BuiltinBundle`、`verifyBuiltinBundle`：ed25519 验签/过期/兼容范围；`checkBundleSafety`：未知原语、R2+ 动作、守卫规则字段、非待审提案拒绝；`installBuiltinBundle` 只写候选；`promoteBuiltinCandidate` 需离线回放 + 只读复验通过；`rollbackBuiltinBundle` 精确回滚）；`knowledge/store.ts` 增加候选表、来源 `bundleId`/`rollbackId`、贡献清单与回滚；`page-graph.ts` 负向标注来源与精确移除；`evolution/evolver.ts` 增加 `replayBuiltinFixtures`；`package.json` 增加 `feedback-pull` / `feedback-replay` 命令与 `scripts/feedback-pull.ts`、`scripts/feedback-replay.ts`；测试 `builtin-bundle.test.ts` |

**仍未做（按评审结论）**：云端生产服务（Ingest / Privacy Gate / Aggregation / Failure research / Success validation / Feedback builder）与真实客户端上传、原图/完整轨迹回流、训练流水线属于 P1/P2，必须先通过生产门禁；本仓库现包含 [本地 HTTP 服务与真机传输联调](../../cloud/README.md)，使用合成样本，不代表生产客户端已接通。
