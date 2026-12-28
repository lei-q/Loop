import { inconclusive } from "../../src/trajectory/learning-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { readJson, readSnapshot, withSnapshot } from "../../src/shared/persistence.ts";
import type { ModelRequest, ModelRole } from "../../src/models/client.ts";
import { isCaptureScreen } from "../../src/shared/screen-privacy.ts";
/**
 * 引擎进程的装配（契约 §0–§3）：把 loop 内核接到 JSON-RPC 上。
 *
 * 与 `scripts/run-task.ts` 的区别只有一处，但很关键：这里**进程内没有 adb**。
 * 观察与执行都走 `device.observe` / `device.act` 请求，交给宿主；引擎只做解析、
 * 决策、守卫与轨迹。这样宿主换掉、设备层换掉，引擎一个字都不用改。
 *
 * 这一层是给 M1 影子运行做靶子的：真宿主还不存在，先用假宿主把协议跑通。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lensEvent, lensPublicRoute, withLens } from "../../../shared/lens.ts";
import type { Readable, Writable } from "node:stream";
import type { Observation, Observer, Planner, TaskSpec } from "../../src/execution/loop.ts";
import { runTask, type LoopDeps } from "../../src/execution/loop.ts";
import { criteriaFor, launchOnly } from "../../src/execution/completion-criteria.ts";
import { gestureOnly } from "../../src/execution/instant.ts";
import { searchStop } from "../../src/execution/search-stop.ts";
import { newPendingActionId } from "../../src/execution/ids.ts";
import { PlaybookPlanner } from "../../src/execution/playbook-planner.ts";
import { UNKNOWN_OUTCOME } from "../../src/execution/run.ts";
import { categoryTarget, searchDestination, withSearchRoute } from "../../src/execution/navigation.ts";
import { containerSwipe } from "../../src/execution/scroll.ts";
import { SkillPlanner } from "../../src/execution/skill-planner.ts";
import { startNavigatorFrom } from "../../src/execution/knowledge-adapters.ts";
import { recoverRun } from "../../src/execution/recovery.ts";
import { checkAcceptance, runEnvironment } from "../../src/evolution/abstraction.ts";
import { abstractAll, ProcessedLedger } from "../../src/evolution/evolver.ts";
import { navigationHints, localTrials, navigationIntent, shortNavigation } from "../../src/evolution/navigation-skills.ts";
import { recordReuseOutcome } from "../../src/evolution/reuse-feedback.ts";
import { ProposalQueue } from "../../src/evolution/proposals.ts";
import { eligibleSkills, trialPlanner, trialSucceeded, type SkillTrial } from "../../src/feedback/skill-trial.ts";
import { firstUsePlanner, recordFirstUse } from "../../src/feedback/first-use.ts";
import { syncIdleFeedback, type IdleSyncConfig } from "../../src/feedback/idle-sync.ts";
import { trafficSource } from "../../src/feedback/traffic.ts";
import { diagnostic, type DiagnosticOp } from "../../src/feedback/diagnostic-report.ts";
import { eraseRequest } from "../../src/feedback/cloud-request.ts";
import { runEvolutionCycle } from "../../src/evolution/cycle.ts";
import { clusterContext, clusterFailedRuns } from "../../src/evolution/research/clusters.ts";
import { researchRun, unprocessedFailedRuns, type ResearchResult } from "../../src/evolution/research/research.ts";
import type { TelemetryPackage, TrajectoryReporter } from "../../src/feedback/telemetry.ts";
import { HistoryIndex } from "../../src/memory/history.ts";
import { buildMemoryBlock } from "../../src/memory/recall.ts";
import { reflectOnRun } from "../../src/memory/reflect.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { runCurator } from "../../src/skills/curator.ts";
import { reviewSkillMerges } from "../../src/skills/merge.ts";
import { skillTemplate, type SkillContent } from "../../src/skills/content.ts";
import { SkillManager } from "../../src/skills/manager.ts";
import { recordSkillOutcomes } from "../../src/skills/outcome.ts";
import { buildSkillBlock } from "../../src/skills/recall.ts";
import { submissionTask } from "../../src/execution/submission.ts";
import { Perception } from "../../src/device/perception.ts";
import { PrimitiveManifest, type RuleBook } from "../../src/governance/aggregates.ts";
import { PrimitiveGateway, type ExecResult, type Executor } from "../../src/governance/gateway.ts";
import { GuardService } from "../../src/governance/guard.ts";
import type { SignedConstitutionOptions } from "../../src/governance/constitution.ts";
import { loadRuleBook } from "../../src/governance/leak.ts";
import { TrajectoryPendingActions } from "../../src/governance/pending-action.ts";
import { KnowledgeStore } from "../../src/knowledge/store.ts";
import { inventory } from "../../src/evolution/inventory.ts";
import { summarizeRun } from "../../src/evolution/telemetry.ts";
import { exploreTarget, demonstratedSearches, recordDemonstrationTrial, saveDemonstratedSearch, type DemonstratedSearch } from "../../src/evolution/demonstrated-search.ts";
import { fillTemplate, templateKey, templateOf } from "../../src/knowledge/playbook.ts";
import { resolveModelsConfig, type ModelsConfig } from "../../src/models/config.ts";
import { piClient } from "../../src/models/pi-client.ts";
import { ModelJudge } from "../../src/models/judge.ts";
import { ModelFailureReviewer } from "../../src/models/failure-reviewer.ts";
import { ModelPlanner } from "../../src/models/planner.ts";
import { ModelRouter } from "../../src/models/router.ts";
import { assertMessage } from "../../src/shared/protocol.ts";
import { RPC_ERRORS, RpcEndpoint, RpcError } from "../../src/shared/rpc.ts";
import type { AssistanceOutcome, HumanChannel } from "../../src/execution/assistance.ts";
import { listScopes, readBlob, readRun, TrajectoryWriter } from "../../src/trajectory/writer.ts";
import type { AnyTrajectoryEvent, Payloads, Scope } from "../../src/trajectory/events.ts";

/**
 * 交给宿主 / 用户的失败原因：宿主拒绝时它已经给了一句人话，直接用它；
 * 超时、断连也翻成人话，不把 RPC 方法名和错误码带出去。
 */
export function failureText(e: unknown): string {
  if (e instanceof RpcError) {
    if (e.code === RPC_ERRORS.refused) return e.message;
    if (e.code === RPC_ERRORS.timeout) return "手机没有及时回应（超时），这一步先停了";
    if (e.code === RPC_ERRORS.closed) return "和手机的连接断了，这一步先停了";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/** 失败研究的空闲扫描间隔：默认 24 小时。 */
const RESEARCH_INTERVAL_MS = 24 * 3_600_000;

interface ResearchState {
  lastRunAt: number | null;
  runCount: number;
}

function readResearchState(file: string): ResearchState {
  if (!existsSync(file)) return { lastRunAt: null, runCount: 0 };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ResearchState>;
    return {
      lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : null,
      runCount: typeof raw.runCount === "number" ? raw.runCount : 0,
    };
  } catch {
    return { lastRunAt: null, runCount: 0 };
  }
}

function writeResearchState(file: string, state: ResearchState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, file);
}

/** 轨迹里第一次观察到的前台包名。 */
function appOf(events: readonly AnyTrajectoryEvent[]): string | null {
  for (const e of events) {
    if (e.type !== "ObservationTaken") continue;
    if (e.payload.package) return e.payload.package;
  }
  return null;
}

export interface HelloConfig {
  scope?: Scope;
  protocolVersion: string;
  hostVersion: string;
  deviceIds: string[];
  primitiveManifest: string[];
  safetyFloor: { commitWords: string[]; humanOnlyKinds: string[]; taintedPolicy: boolean };
  modelRoutes: unknown;
  dataDir: string;
}

export interface RunStartRequest {
  runId: string;
  errandId?: string;
  deviceId: string;
  accountId?: string;
  scope: Scope;
  taskText: string;
  brief?: string;
  targetApp?: string;
  appEnvironment?: TaskSpec["appEnvironment"];
  readOnly?: boolean;
  origin: "chat" | "card" | "job" | "revalidation" | "shadow";
  budget: { maxSteps?: number; maxCostCny?: number; maxMinutes?: number };
  playbookId?: string | null;
  trialSkillId?: string;
  manualTrialVersion?: string;
  pendingActionId?: string | null;
  demonstrationRunId?: string | null;
}

export interface EngineHooks {
  /** 测试用：替换规划方（不给就走 playbook / 模型）。 */
  plannerFactory?(ctx: { task: TaskSpec; knowledge: KnowledgeStore; deviceId: string }): Planner | null;
  /** 观察与动作请求的时限；与宿主侧的超时对齐。 */
  rpcTimeoutMs?: number;
  /** 本地装配配置，不从宿主握手消息读取。 */
  constitution?: SignedConstitutionOptions;
  /**
   * 重试用尽后是否请人示范。影子运行（`origin: "shadow"`）不该打扰人，测试也不该挂在这里。
   * 默认 true，与内核既有行为一致。
   */
  knowledgeHelp?: boolean;
  /** 周期上报包的接收端（宿主接缝 / 测试 fake）；不提供时由引擎向宿主发 feedback.evolution 请求。 */
  trajectoryReporter?: TrajectoryReporter;
}

interface ActiveRun {
  runId: string;
  abort: AbortController;
}

/** 一次运行需要的全部装配；run / resume / 提交共用，避免三处各搭一套。 */
interface Prepared {
  root: string;
  writer: TrajectoryWriter;
  /** 写轨迹 + 推给宿主的那层代理。 */
  tee: TrajectoryWriter;
  knowledge: KnowledgeStore;
  navigation?: SkillTrial[];
  rulebook: RuleBook;
  observer: RpcObserver;
  gateway: PrimitiveGateway;
  pending: TrajectoryPendingActions;
  human: RpcHumanChannel;
}

type PlaybookHit = ReturnType<KnowledgeStore["findPlaybooks"]>[number] | null;

interface BackgroundCall {
  receiptId?: string;
  attempts: number;
  incompleteUsage: boolean;
  kind: "research" | "reflection";
  runId: string;
  model: string;
  cost: number;
  input: number;
  output: number;
  ms: number;
  ok: boolean;
}

type PendingCharge = {account:string; call:BackgroundCall};
const chargesFile = "learning-charges.json";

function pendingCharges(dir: string) {
  return readJson<PendingCharge[]>(join(dir,chargesFile),[]);
}

function sameScope(a: Scope, b: Scope): boolean {
  return a.kind === "account" ? b.kind === "account" && a.account_id === b.account_id : b.kind === "user";
}

interface FoundRun {
  scope: Scope;
  started: Payloads["RunStarted"];
  deviceId: string | null;
}

/** 轨迹里按 runId 找这次运行（续跑要知道当时的作用域、设备与任务）。 */
function findRun(root: string, runId: string): FoundRun | null {
  for (const scope of listScopes(root)) {
    const started = readRun(root, scope, runId).events.find((e) => e.type === "RunStarted");
    if (started && started.type === "RunStarted") return { scope, started: started.payload, deviceId: started.device_id };
  }
  return null;
}

export class Engine {
  private readonly endpoint: RpcEndpoint;
  private readonly hooks: EngineHooks;
  private hello: HelloConfig | null = null;
  private models: ModelsConfig | null = null;
  private rulebook: RuleBook | null = null;
  private active: ActiveRun | null = null;
  /** 当前运行的人工通道：宿主用 `assistance.answer` 回答它。 */
  private human: RpcHumanChannel | null = null;

  constructor(endpoint: RpcEndpoint, hooks: EngineHooks = {}) {
    this.endpoint = endpoint;
    this.hooks = hooks;
    this.register();
  }

  private register(): void {
    this.endpoint.on("engine.hello", (raw) => {
      assertMessage("engine.hello", raw);
      const cfg = raw as HelloConfig;
      if (cfg.scope?.kind === "account" && !cfg.scope.account_id) throw new RpcError(RPC_ERRORS.refused,"缺少账号作用域");
      if (this.hello?.scope && (!cfg.scope || !sameScope(this.hello.scope,cfg.scope))) {
        throw new RpcError(RPC_ERRORS.refused,"不能切换已绑定的账号作用域");
      }
      if (this.hello && this.hello.dataDir !== cfg.dataDir) {
        throw new RpcError(-32002, "引擎已绑定数据目录，不能在握手中切换");
      }
      // 首次握手即验签；后续握手不替换已经固定的公钥和规则库。
      const models = resolveModelsConfig({ injected: cfg.modelRoutes });
      this.rulebook ??= loadRuleBook(join(cfg.dataDir, "trajectory"), { signed: this.hooks.constitution }).rulebook;
      this.models = models;
      this.hello = cfg;
      const capabilities = ["shadow", "resume", "sandbox", "knowledge.inventory", "android.plan", "android.category", "knowledge.demonstrateSearch", "android.exploreSearch", "memory.reflectPending"];
      for (const feature of ["device.waitUntil", "device.treeFrame", "device.prepareTap", "act.longPress", "act.deeplink", "device.searchTab"]) {
        if (cfg.primitiveManifest.includes(feature)) capabilities.push(feature);
      }
      const reply = { kernelVersion: "0.1.0", capabilities, schemaVersion: 1 };
      assertMessage("engine.hello.reply", reply);
      return reply;
    });

    this.endpoint.on("memory.reflectPending", async raw => {
      assertMessage("memory.reflectPending", raw);
      if (!this.hello || this.active) throw new RpcError(RPC_ERRORS.refused,"请在空闲时处理学习队列");
      const {account,durable,ack} = raw as {account:string;durable?:boolean;ack?:string};
      const calls = await this.reflectPending(account, durable, ack);
      assertMessage("memory.reflectPending.reply", {calls});
      return {calls};
    });

    this.endpoint.on("run.start", (raw) => {
      assertMessage("run.start", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      if (this.active) throw new RpcError(-32003, `已有运行在跑：${this.active.runId}`);
      const req = raw as RunStartRequest;
      if (this.hello.scope && !sameScope(this.hello.scope,req.scope)) throw new RpcError(RPC_ERRORS.refused,"运行账号不匹配");
      const manual = req.manualTrialVersion !== undefined;
      if (manual && (!req.readOnly || !req.trialSkillId?.startsWith("fix.") || !req.appEnvironment?.version)) {
        throw new RpcError(RPC_ERRORS.refused, "手动复验需要只读本地技能和应用版本");
      }
      let trial: SkillTrial | undefined;
      if (req.trialSkillId !== undefined) {
        if(req.origin!=="revalidation" || req.demonstrationRunId || req.pendingActionId) throw new RpcError(RPC_ERRORS.refused,"复验入口不合法");
        const store=KnowledgeStore.open(join(this.hello.dataDir,"knowledge"));
        const candidates = this.trialCandidates(req, store, Date.now());
        trial = candidates.find(t => t.skill.id === req.trialSkillId && t.playbook.id === req.playbookId);
        if(!trial) throw new RpcError(RPC_ERRORS.refused,"技能候选不再符合复验条件");
      }
      const abort = new AbortController();
      this.active = { runId: req.runId, abort };
      // 先应答再跑：宿主拿到 accepted 之后，事件通过 run.event 流回来
      void withLens("engine", {
        trace: req.runId, task: req.taskText, errand: req.errandId,
        environment: { device: req.deviceId, app: req.targetApp, version: this.hello.hostVersion,
          environment: req.appEnvironment, budget: req.budget, readOnly: !!req.readOnly },
      }, () => this.run(req, abort.signal, trial))
        .catch((error: unknown) => {
          this.reportRunCrash(req, error);
        })
        .finally(() => {
          if (this.active?.abort === abort) this.active = null;
        });
      return { accepted: true, runId: req.runId };
    });

    this.endpoint.on("run.stop", (raw) => {
      assertMessage("run.stop", raw);
      const { runId } = raw as { runId: string };
      if (!this.active || this.active.runId !== runId) throw new RpcError(-32004, `没有在跑的运行：${runId}`);
      this.active.abort.abort();
      return { stopping: true };
    });

    // 续跑：宿主收到 `run.interrupted` 之后可以要引擎接着做（依赖 P1-3 的恢复机制）
    this.endpoint.on("run.resume", (raw) => {
      assertMessage("run.resume", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      if (this.active) throw new RpcError(-32003, `已有运行在跑：${this.active.runId}`);
      const { runId } = raw as { runId: string };
      const root = join(this.hello.dataDir, "trajectory");
      const scopes = this.hello.scope ? [this.hello.scope] : listScopes(root);
      if (scopes.length > 1) throw new RpcError(RPC_ERRORS.refused,"续跑需要独立的账号作用域");
      const scope = scopes[0];
      const start = scope && readRun(root, scope, runId).events[0];
      if (scope && start && (start.run_id !== runId || !sameScope(scope,start.scope))) {
        throw new RpcError(RPC_ERRORS.refused,"续跑记录与账号或任务不匹配");
      }
      const found = start?.type === "RunStarted" && scope ? {scope,started:start.payload,deviceId:start.device_id} : null;
      if (found && (!found.deviceId || !this.hello.deviceIds.includes(found.deviceId))) {
        throw new RpcError(RPC_ERRORS.refused,"续跑设备与当前设备不匹配");
      }
      const abort = new AbortController();
      this.active = { runId, abort };
      void withLens("engine", { trace: runId }, () => this.resume(runId, found, abort.signal))
        .catch((error: unknown) => {
          this.reportRunCrash({ runId }, error);
        })
        .finally(() => {
          if (this.active?.abort === abort) this.active = null;
        });
      return { accepted: true, runId };
    });

    // 待确认动作：用户确认后才提交；拒绝就结束，不执行任何动作
    this.endpoint.on("pending.confirm", (raw) => {
      assertMessage("pending.confirm", raw);
      return this.confirmPending(raw as { pendingActionId: string; editedText?: string });
    });
    this.endpoint.on("pending.reject", (raw) => {
      assertMessage("pending.reject", raw);
      return this.rejectPending(raw as { pendingActionId: string });
    });

    this.endpoint.on("android.plan", async raw => {
      assertMessage("android.plan", raw);
      if (!this.rulebook || this.active) throw new RpcError(RPC_ERRORS.refused, "引擎尚未就绪或正在运行");
      const action = await planReadOnly(raw as AndroidPlan, this.rulebook);
      const reply = { action };
      assertMessage("android.plan.reply", reply);
      return reply;
    });

    this.endpoint.on("knowledge.demonstrateSearch", raw => {
      assertMessage("knowledge.demonstrateSearch", raw);
      if (!this.hello || this.active) throw new RpcError(RPC_ERRORS.refused, "引擎尚未就绪或正在运行");
      const id = saveDemonstratedSearch(this.hello.dataDir, raw as DemonstratedSearch, Date.now());
      return { id };
    });

    this.endpoint.on("knowledge.inventory", raw => {
      assertMessage("knowledge.inventory", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      const { app, version, locale } = raw as { app: string; version: string; locale: string };
      const reply = inventory(this.hello.dataDir, this.hello.hostVersion, app, version, locale, Date.now());
      assertMessage("knowledge.inventory.reply", reply);
      return reply;
    });

    // 空闲调度来问：现在有哪些流程该重验（契约 §4.2、v1.2）。宿主只负责择时，判断哪条该验由引擎做
    this.endpoint.on("knowledge.revalidation_queue", (raw) => {
      assertMessage("knowledge.revalidation_queue", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      const { limit, staleDays, localTrials: localEnabled, skillTrials } = raw as {
        limit?: number; staleDays?: number; localTrials?: boolean; skillTrials?: boolean;
      };
      const knowledge = KnowledgeStore.open(join(this.hello.dataDir, "knowledge"));
      const due = knowledge.revalidationDue(Date.now(), {
        ...(staleDays === undefined ? {} : { staleDays }),
      });
      const jobs = due
        // 前置核对不过的流程复验也跑不起来：不进队列，免得宿主白跑一次
        .filter((d) => knowledge.playbookPrecondition(d.playbook).ok)
        .slice(0, limit)
        .map((d) => ({
          playbookId: d.playbook.id,
          taskText: fillTemplate(d.playbook.template, ["测试"]),
          app: d.playbook.app,
          reasons: d.reasons,
          daysSinceSuccess: d.daysSinceSuccess,
        }));
      const cloud = skillTrials && (limit ?? 0) > 0
        ? eligibleSkills(knowledge, this.hello.dataDir, this.hello.hostVersion, "candidate")[0] : undefined;
      const local = localEnabled && (limit ?? 0) > 0
        ? localTrials(knowledge, this.hello.dataDir, Date.now(), true).find(t => !t.ready) : undefined;
      const trial = cloud ?? local;
      const reply = { jobs: trial ? [{
        trialSkillId:trial.skill.id, playbookId:trial.playbook.id, taskText:`只读复验导航技能 ${trial.skill.id}`,
        app:trial.playbook.app,reasons:[trial.local ? "local_trial" : "skill_trial"],daysSinceSuccess:null,
      }, ...jobs.filter(j=>j.playbookId!==trial.playbook.id)].slice(0,limit) : jobs };
      assertMessage("knowledge.revalidation_queue.reply", reply);
      return reply;
    });

    // 空闲调度来让引擎整理技能库（P3）：dryRun 只算计划不落盘；间隔与状态由引擎侧的 curator 管。
    // merge=true 时顺带跑一次 LLM 合并建议 pass（只出报告，不改技能库）。
    this.endpoint.on("skills.curator", async (raw) => {
      assertMessage("skills.curator", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      const { dryRun, merge } = raw as { dryRun: boolean; merge?: boolean };
      const root = join(this.hello.dataDir, "skills");
      const manager = SkillManager.open(root);
      const now = Date.now();
      const report: Record<string, unknown> = { ...runCurator(manager, root, { now, dryRun }) };
      const evolution = join(this.hello.dataDir,"evolution");
      report["learningPending"] = readSnapshot(evolution,()=>pendingCharges(evolution).length > 0) || ["reflections.json", "research-processed.json"].some(file =>
        ProcessedLedger.open(join(this.hello!.dataDir, "evolution", file)).hasQueuedWork());
      if (merge === true) {
        const models = this.models;
        const role = models?.roles.learning ?? models?.roles.evolution;
        if (models && role) {
          const router = new ModelRouter({ ...models, roles: { ...models.roles, learning: role } }, piClient);
          report["merge"] = await reviewSkillMerges(manager, { model: router, now });
        } else {
          report["merge"] = { at: now, dryRun: true, ran: false, cost: 0, suggestions: [], error: "没有配置 learning 或 evolution 模型角色" };
        }
      }
      const reply = { report };
      assertMessage("skills.curator.reply", reply);
      return reply;
    });

    // 空闲调度来让引擎做一次失败研究（P4）：默认 24 小时间隔、首次只记时钟；dryRun 不落盘不记台账。
    this.endpoint.on("evolution.research", async (raw) => {
      assertMessage("evolution.research", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      const { limit, dryRun } = raw as { limit: number; dryRun: boolean };
      const models = this.models;
      const now = Date.now();
      const dir = join(this.hello.dataDir, "evolution");
      const root = join(this.hello.dataDir, "trajectory");
      const ledgerFile = join(dir, "research-processed.json");
      if (!models || !(models.roles.evolution ?? models.roles.learning)) {
        if (!dryRun) {
          const ledger = ProcessedLedger.open(ledgerFile);
          const pending = unprocessedFailedRuns(root, ledger, 100);
          ledger.defer(pending.map(c => c.runId), "research", "unconfigured", now);
        }
        throw new RpcError(RPC_ERRORS.refused, "没有配置 evolution 或 learning 模型角色，无法做失败研究");
      }
      const reply = (report: Record<string, unknown>) => {
        const out = { report };
        assertMessage("evolution.research.reply", out);
        return out;
      };
      const stateFile = join(dir, "research-state.json");
      if (!dryRun) {
        const state = readResearchState(stateFile);
        if (state.lastRunAt === null) {
          writeResearchState(stateFile, { lastRunAt: now, runCount: state.runCount });
          return reply({ at: now, ran: false, dryRun: false, reason: "first_seen", processed: 0, failed: 0, remaining: 0, results: [] });
        }
        if (now - state.lastRunAt < RESEARCH_INTERVAL_MS) {
          return reply({ at: now, ran: false, dryRun: false, reason: "not_due", processed: 0, failed: 0, remaining: 0, results: [] });
        }
      }
      const ledger = ProcessedLedger.open(ledgerFile);
      const max = Math.max(0, Math.min(Math.floor(limit), 10));
      const allCandidates = unprocessedFailedRuns(root, ledger, 100);
      const clusters = clusterFailedRuns(allCandidates).slice(0, 20);
      const candidates = allCandidates.slice(0, max);
      const results: Array<Record<string, unknown>> = [];
      for (const c of candidates) {
        const r = await this.researchFailure(c.runId, c.events, dryRun, clusterContext(clusters, c.runId));
        if (!r) continue;
        results.push({
          runId: c.runId,
          ok: r.ok,
          ...(r.summary ? { summary: r.summary } : {}),
          ...(r.layer ? { layer: r.layer } : {}),
          ...(r.skillPatch ? { skillPatch: r.skillPatch } : {}),
          ...(r.proposalId ? { proposalId: r.proposalId } : {}),
          ...(r.error ? { error: r.error } : {}),
          ...(r.model ? { model: r.model } : {}),
          cost: r.cost,
        });
      }
      const remaining = unprocessedFailedRuns(root, ProcessedLedger.open(ledgerFile), 100).length;
      if (!dryRun) {
        const prev = readResearchState(stateFile);
        writeResearchState(stateFile, { lastRunAt: now, runCount: prev.runCount + 1 });
      }
      const cost = results.reduce((n, r) => n + (typeof r["cost"] === "number" ? r["cost"] : 0), 0);
      return reply({ at: now, ran: !dryRun, dryRun, processed: results.filter((x) => x["ok"]).length, failed: results.filter((x) => !x["ok"]).length, remaining, cost, clusters, results });
    });

    this.endpoint.on("feedback.diagnostic", raw => {
      assertMessage("feedback.diagnostic", raw);
      if (!this.hello || this.active) throw new RpcError(RPC_ERRORS.refused, "请在空闲握手后查看诊断");
      const result = diagnostic(this.hello.dataDir, raw as DiagnosticOp);
      assertMessage("feedback.diagnostic.reply", result);
      return result;
    });

    this.endpoint.on("feedback.eraseRequest", raw => {
      assertMessage("feedback.eraseRequest", raw);
      if (!this.hello || this.active) throw new RpcError(RPC_ERRORS.refused, "请在空闲握手后申请撤回");
      const { origin, throughMs } = raw as { origin: string; throughMs: number };
      const reply = { request: eraseRequest(this.hello.dataDir, origin, throughMs) };
      assertMessage("feedback.eraseRequest.reply", reply);
      return reply;
    });

    this.endpoint.on("feedback.sync", async (raw) => {
      assertMessage("feedback.sync", raw);
      if (!this.hello || this.active) throw new RpcError(RPC_ERRORS.refused, "仅空闲握手后可同步");
      const report = await syncIdleFeedback(this.hello.dataDir, this.hello.hostVersion, raw as IdleSyncConfig, async (req) => {
        assertMessage("feedback.http", req);
        const reply = await this.endpoint.request("feedback.http", req, 6000);
        assertMessage("feedback.http.result", reply);
        const result = reply as { ok: boolean; data?: unknown };
        if (!result.ok) throw new Error("宿主未完成同步请求");
        return result.data;
      });
      assertMessage("feedback.sync.reply", { report });
      return { report };
    });

    // 空闲调度来让引擎跑一次进化周期（12-15 计划 Task 5/7）：摘要快照、失败簇、提案、脱敏上报包。
    // 上报包交给宿主接缝（feedback.evolution）或注入的 fake reporter，引擎里不发网络请求。
    // 默认 24 小时间隔、首次只记时钟（dryRun 不受门控）；force 跳过间隔门控。
    this.endpoint.on("evolution.cycle", async (raw) => {
      assertMessage("evolution.cycle", raw);
      if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
      const { dryRun, rebuild, maxRuns, force } = raw as { dryRun: boolean; rebuild?: boolean; maxRuns?: number; force?: boolean };
      const dataDir = this.hello.dataDir;
      const now = Date.now();
      const stateFile = join(dataDir, "evolution", "cycle-state.json");
      if (!dryRun && force !== true) {
        const state = readResearchState(stateFile);
        if (state.lastRunAt === null) {
          writeResearchState(stateFile, { lastRunAt: now, runCount: state.runCount });
          const out = { report: { cycleId: `cyc-first-${now}`, startedAt: new Date(now).toISOString(), finishedAt: new Date(now).toISOString(), processed: 0, awaitingReview: 0, awaitingAttribution: 0, admitted: 0, failureClusters: 0, proposalsCreated: 0, reportQueued: false, warnings: [], ran: false, reason: "first_seen" } };
          assertMessage("evolution.cycle.reply", out);
          return out;
        }
        if (now - state.lastRunAt < RESEARCH_INTERVAL_MS) {
          const out = { report: { cycleId: `cyc-skip-${now}`, startedAt: new Date(now).toISOString(), finishedAt: new Date(now).toISOString(), processed: 0, awaitingReview: 0, awaitingAttribution: 0, admitted: 0, failureClusters: 0, proposalsCreated: 0, reportQueued: false, warnings: [], ran: false, reason: "not_due" } };
          assertMessage("evolution.cycle.reply", out);
          return out;
        }
      }
      const root = join(dataDir, "trajectory");
      const models = this.models;
      let review: import("../../src/evolution/abstraction.ts").ModelReview | undefined;
      let failureReviewer: import("../../src/evolution/attribution.ts").FailureReviewer | undefined;
      const judgeRole = models?.roles.judging ?? models?.roles.execution_decision ?? models?.roles.default;
      if (models && judgeRole) {
        const router = new ModelRouter({ ...models, roles: { ...models.roles, judging: judgeRole } }, piClient);
        try {
          const judge = new ModelJudge(router, { allowTreeOnly: true });
          review = { review: (runId, events, blobs) => judge.review(runId, events, blobs) };
        } catch {
          // 裁判模型看不到截图也不允许共享界面文字：本轮不做模型复核，成功运行留待复核。
        }
        const blobsFor = (runId: string) => (ref: import("../../src/trajectory/events.ts").BlobRef) => {
          const scope = findRun(root, runId)?.scope;
          return scope ? readBlob(root, scope, ref) : null;
        };
        failureReviewer = new ModelFailureReviewer(router, blobsFor);
      }
      const reporter = this.hooks.trajectoryReporter ?? new RpcTrajectoryReporter(this.endpoint);
      const { report } = await runEvolutionCycle({
        trajectoryRoot: root,
        knowledgeDir: join(dataDir, "knowledge"),
        stateDir: join(dataDir, "evolution"),
        now,
        ...(review ? { review } : {}),
        ...(failureReviewer ? { failureReviewer } : {}),
        reporter,
        dryRun,
        ...(rebuild === true ? { rebuild: true } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
      });
      if (!dryRun) {
        const prev = readResearchState(stateFile);
        writeResearchState(stateFile, { lastRunAt: now, runCount: prev.runCount + 1 });
      }
      const out = { report: { ...report, ran: !dryRun } };
      assertMessage("evolution.cycle.reply", out);
      return out;
    });

    // 宿主回答了协助请求：交给当前运行的通道；不是这次的运行就给个明白的回执
    this.endpoint.on("assistance.answer", (raw) => {
      assertMessage("assistance.answer", raw);
      const { runId, requestId, answer } = raw as { runId: string; requestId?: string; answer: string };
      if (!this.human || this.human.runId !== runId) return { received: false, reason: `没有等待协助的运行：${runId}` };
      return { received: this.human.answer(answer, requestId) };
    });
  }

  private trialCandidates(req: RunStartRequest, store: KnowledgeStore, now: number): SkillTrial[] {
    const { dataDir, hostVersion } = this.hello!;
    if (req.trialSkillId?.startsWith("fix.demo.")) {
      if (!req.manualTrialVersion || !req.targetApp || !req.appEnvironment) return [];
      return demonstratedSearches(dataDir, req.targetApp, req.appEnvironment, now).filter(t => t.skill.version === req.manualTrialVersion);
    }
    if (!req.trialSkillId?.startsWith("fix.")) return eligibleSkills(store, dataDir, hostVersion, "candidate", now);
    const manual = req.manualTrialVersion !== undefined;
    return localTrials(store, dataDir, now, false, manual)
      .filter(t => (manual ? t.skill.version === req.manualTrialVersion : !t.ready) && t.playbook.app === req.targetApp);
  }

  private attachVerifier(prep: Prepared, req: RunStartRequest, deps: LoopDeps, resumed = false) {
    let review: Awaited<ReturnType<ModelJudge["review"]>> | undefined;
    if (req.origin === "chat") {
      const models = this.models!;
      // 托管配置只下发 execution_decision；复用同一手机模型，独立上下文，不另找服务。
      const judging = models.roles.judging ?? models.roles.execution_decision ?? models.roles.default;
      const router = new ModelRouter({ ...models, roles: { ...models.roles, judging } }, piClient);
      deps.collectCommentTree = router.mayShareUiTree;
      deps.verifyCompletion = async (record, stopped, missing) => {
        const { events, corruptLines } = readRun(prep.root, req.scope, req.runId);
        const rule = checkAcceptance(resumed ? events.filter(e => e.type !== "RunInterrupted") : events);
        if (corruptLines || !rule.pass) return { pass: false, reason: rule.reasons.join("；") || "轨迹不完整" };
        if (events.some((e) => e.type === "GuardDecided" && e.payload.matched_rules.includes("host_floor") && e.payload.reason !== "host_optional_skipped")) {
          return { pass: false, reason: "宿主安全底线已拒绝动作" };
        }
        const vision = router.canSeeScreens("judging");
        if (!judging || (!vision && !router.mayShareUiTree)) {
          review = { pass:false, unavailable:true, reason:"没有获准使用的核验路由或屏幕证据" };
          return review;
        }
        const judge = new ModelJudge(router, { allowTreeOnly: true });
        review = await judge.review(req.runId, events, (ref) => readBlob(prep.root, req.scope, ref), {
          stopped,
          missing,
          record: (res) => record({
            role: "judging", model: res.model, input_summary: `完成核验；${vision ? "截图" : "仅界面文字"}`,
            output: res.ok ? res.text : `错误：${res.error}`, tokens: res.tokens, cost: res.cost,
            latency_ms: res.latencyMs, timed_out: res.timedOut,
            attempts: res.attempts, incomplete_usage: res.incompleteUsage,
          }),
        });
        return review;
      };
    }
    return () => review;
  }

  private async run(req: RunStartRequest, signal: AbortSignal, trial?: SkillTrial): Promise<void> {
    const prep = this.prepare(req.runId, req.deviceId, req.origin);
    const { task, hit } = this.buildTask(req, prep.knowledge);
    const primary = task.subgoals[0];
    prep.observer.preferTree = !!(primary?.launchOnly || primary?.gesture || primary?.search) || !this.models?.consent.screenshots;
    const recall = this.recallFor(req, hit);
    const skills = req.origin === "shadow" || req.origin === "revalidation" ? null : this.skillsFor(req.targetApp ?? hit?.playbook.app ?? null, task);
    if (skills) task.recommendedSkills = skills.refs;
    if (trial) {
      task.playbookId = null;
      task.subgoals = [{id:"task",description:"严格只读复验",acceptanceRules:["页面指纹逐步一致"],accept:()=>false,plannerMayAccept:true,maxAttempts:1}];
    }
    const planner = trial ? trialPlanner(trial,prep.knowledge) : this.buildPlanner(task, prep, req, hit, recall, skills);

    const deps = this.loopDeps(prep, planner, req, signal);
    if (trial) {deps.strictTrial=true; delete deps.human;}
    if (trial?.pages) deps.pages = trial.pages;
    const reviewResult = this.attachVerifier(prep, req, deps);
    let result: Awaited<ReturnType<typeof runTask>> | null = null;
    let failure: string | null = null;
    try {
      result = await runTask(deps, task);
    } catch (e) {
      failure = failureText(e);
    }
    const review = reviewResult();
    if (req.origin === "chat" || trial) {
      try {
        const events = readRun(prep.root, req.scope, req.runId).events;
        const usage = summarizeRun({ runId: req.runId, events })?.usage;
        const start = events.find(event => event.type === "RunStarted");
        const startedAt = start && trafficSource(events) ? Date.parse(start.ts) : undefined;
        for (const replay of usage?.replays ?? []) {
          if (replay.bundleId && replay.incident) prep.knowledge.suspendBuiltin(replay.bundleId, startedAt);
        }
      } catch { failure = "无法核对本机公共包状态，请先检查记录"; }
    }
    if (trial) {
      let promoted=false;
      try {
        const now=Date.now();
        const {events,corruptLines}=readRun(prep.root,req.scope,req.runId);
        const store=KnowledgeStore.open(join(this.hello!.dataDir,"knowledge"));
        const manual = req.manualTrialVersion !== undefined;
        const candidates = this.trialCandidates(req, store, now);
        const valid = candidates.some(t => (manual || !t.ready) && t.bundleId === trial.bundleId && t.skill.id === trial.skill.id && t.playbook.id === trial.playbook.id);
        const passed=valid && !signal.aborted && result?.outcome==="success" && !corruptLines && trialSucceeded(trial,events);
        const executed = events.some(e => e.type === "ActionExecuted" && !e.payload.gate_id && !e.payload.outcome_unknown);
        if (!signal.aborted && result && !corruptLines && !inconclusive(events) && valid && (!manual || executed)) {
          if (trial.pages) {
            promoted = recordDemonstrationTrial(this.hello!.dataDir, trial.skill.id, req.runId, passed, now);
          } else if (trial.local) {
            const manager = SkillManager.open(join(this.hello!.dataDir, "skills"));
            promoted = manager.recordOutcome(trial.skill.id, { ok: passed, at: now, runId: req.runId,
              trialVersion: trial.skill.version, appVersion: req.appEnvironment?.version,
              environment: runEnvironment(events, trial.playbook.app, req.runId, now) }).ok && passed;
          } else {
            promoted = store.recordBuiltinTrial(trial.skill.id, trial.bundleId, trial.playbook.id, req.runId, passed, now) && passed;
          }
        }
      } catch {failure="技能复验证据未能保存";}
      this.endpoint.notify("run.event",{runId:req.runId,event:{type:"ReuseRecorded",skillId:trial.skill.id,playbookId:trial.playbook.id,recorded:promoted?"success":"failure",reason:promoted?"技能只读复验通过，已晋升":"复验未通过，保留候选"}});
    } else if (result && !signal.aborted) await this.recordReuse(prep, req, result, review);
    const learningPending = result && !signal.aborted && !review?.unavailable && !review?.uncertain
      ? await this.learnFromRun(prep, req, result) : false;
    this.reportFinished(prep, req.runId, req.scope, result, failure, undefined, learningPending);
  }

  /**
   * A run must always have a terminal notification. Preparation, planning and
   * final persistence happen outside the runTask catch, so an exception there
   * used to become an unhandled rejection and close stdout before the host saw
   * run.finished.
   */
  private reportRunCrash(req: Pick<RunStartRequest, "runId">, error: unknown): void {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(`[engine] run ${req.runId} crashed before run.finished\n${detail}`);
    const done = {
      runId: req.runId,
      outcome: "fail" as const,
      result: failureText(error) || "引擎运行异常",
      selfReported: "unknown" as const,
      lastSeen: [],
      steps: 0,
      cost: 0,
      prelimFailureTag: "engine_crash",
    };
    try {
      assertMessage("run.finished", done);
      if (this.active?.runId === req.runId) this.active = null;
      this.endpoint.notify("run.finished", done);
    } catch (notifyError) {
      const detail2 = notifyError instanceof Error ? notifyError.stack ?? notifyError.message : String(notifyError);
      console.error(`[engine] could not report run.finished for ${req.runId}\n${detail2}`);
    }
  }

  // -------------------------------------------------------------------------
  // 运行：准备、执行、续跑、待确认
  // -------------------------------------------------------------------------

  private prepare(runId: string, deviceId: string, origin?: RunStartRequest["origin"]): Prepared {
    const root = join(this.hello!.dataDir, "trajectory");
    const writer = new TrajectoryWriter({ root });
    const knowledge = KnowledgeStore.open(join(this.hello!.dataDir, "knowledge"));
    const rulebook = origin === "shadow" ? this.rulebook!.forShadowRun() : this.rulebook!;
    const manifest = this.hello!.primitiveManifest;
    const observable = new RpcObserver(this.endpoint, deviceId, runId, manifest, this.hooks.rpcTimeoutMs);
    observable.allowVision = !!this.models?.consent.screenshots &&
      [this.models.roles.execution_decision ?? this.models.roles.default, this.models.roles.advisor, this.models.roles.fallback,
        this.models.roles.judging].some(role => role?.vision);
    const executor = new RpcExecutor(this.endpoint, deviceId, runId, manifest, observable, this.hooks.rpcTimeoutMs);
    const gateway = new PrimitiveGateway(
      new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }),
      executor,
    );
    const tee = this.teeWriter(writer, runId);
    const human = new RpcHumanChannel(this.endpoint, runId);
    this.human = human;
    return {
      root,
      writer,
      tee,
      knowledge,
      rulebook,
      observer: observable,
      gateway,
      // 用 tee：待确认动作的创建/确认/拒绝也要让宿主看到
      pending: TrajectoryPendingActions.load(root, tee),
      human,
    };
  }

  private buildTask(req: RunStartRequest, knowledge: KnowledgeStore): { task: TaskSpec; hit: PlaybookHit } {
    const { template } = templateOf(req.taskText);
    const onlyOpen = req.origin === "chat" && !!req.targetApp && launchOnly(req.taskText);
    const gesture = req.origin === "chat" && !req.readOnly && req.targetApp && !req.demonstrationRunId && !req.pendingActionId
      ? gestureOnly(req.taskText) : undefined;
    const search = ((req.origin === "chat" && !req.readOnly) || req.origin === "shadow") && !req.demonstrationRunId && !req.pendingActionId && !req.playbookId
      ? searchStop(req.taskText, req.targetApp) : undefined;
    const now = Date.now();
    const candidates = onlyOpen || gesture ? [] : knowledge.findPlaybooks(template, now);
    // 前置核对：页面图里已经没有它引用的页面，就不要硬重放（重放只会一路走偏）
    const usable = candidates.filter((x) => {
      if (req.targetApp && x.playbook.app !== req.targetApp) return false;
      // Only short, independently trusted navigation can precede model judgment.
      if (req.origin !== "revalidation" && (!req.targetApp || !shortNavigation(x.playbook, now))) return false;
      const version = req.appEnvironment?.version;
      if (req.origin !== "revalidation" && version && x.playbook.outcomes.some(o => o.appVersion) &&
          !x.playbook.outcomes.some(o => o.success && o.appVersion === version)) return false;
      const check = knowledge.playbookPrecondition(x.playbook, req.origin === "revalidation" ? undefined : now);
      if (check.ok) return true;
      this.endpoint.notify("run.event", {
        runId: req.runId,
        event: { type: "PlaybookPreconditionFailed", playbookId: x.playbook.id, problems: check.problems },
      });
      return false;
    });
    const hit = (req.playbookId ? usable.find((x) => x.playbook.id === req.playbookId) : usable[0]) ?? null;
    const criteria = criteriaFor(req.taskText);
    const task: TaskSpec = {
      runId: req.runId,
      scope: req.scope,
      deviceId: req.deviceId,
      trigger: req.origin === "revalidation" ? "revalidation" : req.origin === "job" ? "daily_plan" : "user",
      // 复验按执行模式跑：它就是要把流程重放一遍；其余情况命中可信 playbook 才用执行模式（方案第 6 节）
      mode: req.origin === "revalidation" || hit?.state === "trusted" ? "execution" : "learning",
      taskText: req.taskText,
      brief: typeof req.brief === "string" ? req.brief : undefined,
      targetApp: req.targetApp,
      loopVersion: this.hello!.hostVersion,
      appEnvironment: req.appEnvironment,
      origin: req.origin,
      executeTask: req.origin === "chat" && !req.readOnly,
      readOnly: req.readOnly,
      playbookId: hit?.playbook.id ?? null,
      demonstrationRunId: req.demonstrationRunId ?? null,
      subgoals: [
        {
          id: "task",
          description: req.taskText,
          launchOnly: onlyOpen,
          ...(gesture ? { gesture, maxAttempts: 1 } : {}),
          ...(search ? { search, directSearch: req.origin === "chat" && !req.readOnly && this.hello!.primitiveManifest.includes("act.deeplink") } : {}),
          acceptanceRules: onlyOpen ? ["目标应用连续两次在前台，不操作页面"] : ["由你判断：任务要的结果已经出现在屏幕上，或已经看到并能说出要找的信息", ...criteria.rules],
          accept: () => false,
          plannerMayAccept: true,
          checkClaim: criteria.check,
          rememberScreens: criteria.rememberScreens,
        },
      ],
    };
    return { task, hit };
  }

  /** 运行开始时的记忆召回（只对用户任务）：返回冻结的块与条数；影子运行与复验不注入。 */
  private recallFor(req: RunStartRequest, hit: PlaybookHit): { block: string; count: number } | null {
    if (!this.hello || req.origin === "shadow" || req.origin === "revalidation") return null;
    try {
      const dir = join(this.hello.dataDir, "memory");
      const store = MemoryStore.open(dir);
      const history = HistoryIndex.open(dir);
      const r = buildMemoryBlock({
        store,
        history,
        query: { app: req.targetApp ?? hit?.playbook.app ?? null, onlyThisApp: !!req.targetApp, taskText: req.taskText, now: Date.now() },
      });
      if (r.entryIds.length > 0) store.markUsed(r.entryIds, Date.now());
      return r.block ? { block: r.block, count: r.count } : null;
    } catch {
      return null; // 记忆读不出来不影响任务
    }
  }

  /** 运行结束后的学习（P2）：记一条历史索引，并对用户任务做一次运行后反思写入记忆。失败不影响运行终态。 */
  private async learnFromRun(prep: Prepared, req: RunStartRequest, result: Awaited<ReturnType<typeof runTask>>): Promise<boolean> {
    if (!this.hello || req.origin === "shadow" || req.origin === "revalidation") return false;
    try {
      const dir = join(this.hello.dataDir, "memory");
      const memory = MemoryStore.open(dir);
      const history = HistoryIndex.open(dir);
      const events = readRun(prep.root, req.scope, req.runId).events;
      // 技能使用结果回写（P3）：轨迹里 via_skill 标出的技能记一次成败；中止不算在技能头上。
      try {
        recordSkillOutcomes(SkillManager.open(join(this.hello.dataDir, "skills")), events, result.outcome, Date.now());
      } catch {
        // 技能统计失败不影响运行终态。
      }
      const app = appOf(events) ?? "";
      const summary = (result.outcome === "success" && result.claims.map((c) => c.evidence).join("；")) || result.reason || result.outcome;
      history.add({ runId: req.runId, at: Date.now(), app, taskText: req.taskText, outcome: result.outcome, summary });
      const models = this.models;
      // 只有显式配置了学习/进化角色才做反思（低频角色单独配；不拿执行决策模型去猜）。
      const learning = models?.roles.learning ?? models?.roles.evolution;
      if (!models || !learning) {
        if (result.outcome === "fail") {
          const ledger = ProcessedLedger.open(join(this.hello.dataDir, "evolution", "research-processed.json"));
          ledger.defer([req.runId], "research", "unconfigured", Date.now());
        }
        return false;
      }
      if (!models.consent.uiTree || inconclusive(events) || events.some(e => e.type === "ObservationTaken" && isCaptureScreen(e.payload))) return false;
      if (req.origin === "chat" && this.hello.primitiveManifest.includes("memory.reflectPending")) {
        if (req.scope.kind !== "account") return false;
        const queue = this.reflectionQueue(req.scope.account_id);
        if (!queue) return false;
        queue.ledger.defer([req.runId], "reflection", "queued", Date.now(), queue.route);
        if (result.outcome === "fail") queue.failures.defer([req.runId], "research", "queued", Date.now(), queue.route);
        return true;
      }
      const router = new ModelRouter({ ...models, roles: { ...models.roles, learning } }, piClient);
      await reflectOnRun({ model: router, events, memory, now: Date.now(), runId: req.runId, app: app || null });
      // 失败研究（P4）：失败运行交研究 worker 产出根因/技能补丁/提案；按 runId 幂等。
      if (result.outcome === "fail") await this.researchFailure(req.runId, events);
    } catch {
      // 学习失败不能吞掉终态，也不能因此重做手机动作。
    }
    return false;
  }

  private reflectionQueue(account: string) {
    const models = this.models;
    const learning = models?.roles.learning ?? models?.roles.evolution;
    if (!models || !learning || !this.hello || !models.consent.uiTree) return;
    const endpoint = models.endpoints[learning.endpoint]!;
    const research = models.roles.evolution ?? learning;
    const route = createHash("sha256").update(JSON.stringify([
      account, endpoint.baseUrl, endpoint.protocol, learning.model, models.consent,
      models.endpoints[research.endpoint]?.baseUrl, research.model,
    ])).digest("hex");
    const ledger = ProcessedLedger.open(join(this.hello.dataDir,"evolution","reflections.json"));
    const failures = ProcessedLedger.open(join(this.hello.dataDir,"evolution","research-processed.json"));
    return {ledger, failures, route, learning, models, dir:this.hello.dataDir};
  }

  private async reflectPending(account: string, durable = false, ack?: string) {
    const evolution = join(this.hello!.dataDir,"evolution");
    if (durable) {
      const unpaid = withSnapshot(evolution,writes => {
        const charges = pendingCharges(evolution);
        if (!ack) return charges.find(entry => entry.account === account)?.call;
        const remaining = charges.filter(entry => entry.account !== account || entry.call.receiptId !== ack);
        if (remaining.length !== charges.length) writes.set(chargesFile,JSON.stringify(remaining));
        return undefined;
      });
      if (ack || unpaid) return unpaid ? [unpaid] : [];
    }
    const queue = this.reflectionQueue(account);
    if (!queue) return [];
    const {ledger,failures,route,learning,models,dir} = queue;
    const root = join(dir,"trajectory");
    const reflection = ledger.pendingFor(route)[0];
    const runId = reflection ?? failures.pendingFor(route,"research")[0];
    if (!runId) return [];
    const release = reflection ? ledger.claim(runId) : failures.claim(runId);
    if (!release) return [];
    try {
      const run = readRun(root,{kind:"account",account_id:account},runId);
      const first = run.events[0];
      if (run.corruptLines || first?.type !== "RunStarted" || first.payload.origin !== "chat" ||
          first.scope.kind !== "account" || first.scope.account_id !== account || first.run_id !== runId || inconclusive(run.events) ||
          !run.events.some(e => e.type === "RunFinished") || run.events.some(e => e.type === "ObservationTaken" && isCaptureScreen(e.payload))) {
        (reflection ? ledger : failures).add(runId,false,Date.now());
        return [];
      }
      const jobs = reflection ? ledger : failures;
      const kind = reflection ? "reflection" : "research";
      const attempt = jobs.beginAttempt(runId);
      if (!attempt) return [];
      const roles = {...models.roles, learning, evolution:models.roles.evolution ?? learning};
      const router = new ModelRouter({...models,roles},piClient,Date.now,{maxDurationMs:120_000});
      const calls: BackgroundCall[] = [];
      const model = {call:async (role:ModelRole,request:ModelRequest) => {
        const response = await router.call(role,request);
        const call: BackgroundCall = {
          kind, runId, model:response.model, cost:response.cost, ...response.tokens, ms:response.latencyMs,
          ok:response.ok, attempts:response.attempts ?? 1,
          incompleteUsage:!!response.incompleteUsage || (!response.tokens.input && !response.tokens.output),
        };
        if (durable) {
          call.receiptId = randomUUID();
          withSnapshot(evolution,writes => {
            writes.set(chargesFile,JSON.stringify([...pendingCharges(evolution),{account,call}]));
          });
        }
        calls.push(call);
        return response;
      }};
      if (!reflection) {
        await this.researchFailure(runId,run.events,false,null,{ledger:failures,model,attempt});
        return calls;
      }
      const memory = MemoryStore.open(join(dir,"memory"));
      const outcome = await reflectOnRun({events:run.events,memory,now:Date.now(),runId,app:appOf(run.events),model});
      if (outcome.ok || outcome.applied || attempt >= 2) ledger.add(runId,outcome.ok,Date.now());
      return calls;
    } finally { release(); }
  }

  /** 研究一次失败运行（P4）：调用研究 worker，补丁/提案落盘；按 runId 记台账保证只研究一次。 */
  private async researchFailure(
    runId: string, events: readonly AnyTrajectoryEvent[], dryRun = false, clusterNote: string | null = null,
    claimed?: {ledger: ProcessedLedger; model: Pick<ModelRouter,"call">; attempt:number},
  ): Promise<ResearchResult | null> {
    if (!this.hello) return null;
    const models = this.models;
    const role = models?.roles.evolution ?? models?.roles.learning;
    if (!models || !role) return null;
    const dir = join(this.hello.dataDir, "evolution");
    const ledger = claimed?.ledger ?? ProcessedLedger.open(join(dir, "research-processed.json"));
    const release = dryRun || claimed ? undefined : ledger.claim(runId);
    if (!dryRun && !claimed && !release) return null;
    try {
      const router = claimed?.model ?? new ModelRouter({ ...models, roles: { ...models.roles, evolution: role } }, piClient);
      const skills = SkillManager.open(join(this.hello.dataDir, "skills"));
      const proposalFile = join(dir, "proposals.json");
      const r = await researchRun({
        model: router,
        events,
        now: Date.now(),
        runId,
        skills,
        proposals: { queue: ProposalQueue.open(proposalFile), file: proposalFile },
        ...(clusterNote ? { digest: { background: clusterNote } } : {}),
        ...(dryRun ? { dryRun: true } : {}),
      });
      if (!dryRun) {
        if (r.ok && !r.proposalError) ledger.add(runId, true, Date.now());
        else if (claimed && (r.skillPatch === "applied" || claimed.attempt >= 2)) {
          ledger.add(runId, false, Date.now());
        } else if (!claimed) ledger.defer([runId], "research", "unavailable", Date.now());
      }
      return r;
    } finally {
      release?.();
    }
  }

  /** 技能说明层召回（P3）：按当前 app 取可用技能的说明，进规划提示词；影子与复验不注入。 */
  private skillsFor(app: string | null, task: TaskSpec): ReturnType<typeof buildSkillBlock> | null {
    if (!this.hello) return null;
    try {
      const manager = SkillManager.open(join(this.hello.dataDir, "skills"));
      const key = templateKey(templateOf(task.taskText).template);
      const r = buildSkillBlock(manager, { app, include: skill => {
        if (skill.dependency) return false; // 固化技能按当前节点提供提示，避免把旧任务说明作为全程背景。
        const template = skillTemplate(skill.content);
        return (!skill.content.app || skill.content.app === app) && (!template || templateKey(template) === key);
      } });
      return r.block ? r : null;
    } catch {
      return null;
    }
  }

  /** 按任务模板找一条可用的固化技能（生效优先于候选）。 */
  private skillForTask(template: string, app?: string): { id: string; version: string; content: SkillContent } | null {
    if (!this.hello || !template) return null;
    try {
      const manager = SkillManager.open(join(this.hello.dataDir, "skills"));
      const hit = manager
        .list()
        .find(s => s.usage.state === "active" && (s.createdBy === "user" || s.createdBy === "maintainer") &&
          !!app && s.content.app === app && s.content.steps.length > 0 && templateKey(skillTemplate(s.content) ?? "") === templateKey(template));
      return hit ? { id: hit.id, version: hit.version, content: hit.content } : null;
    } catch {
      return null;
    }
  }

  /** 规划方按需构造：注入了就用注入的；playbook 走不通退给模型，没有模型路由就明确报错。 */
  private buildPlanner(task: TaskSpec, prep: Prepared, req: RunStartRequest, hit: PlaybookHit, memory: { block: string; count: number } | null = null, skills: { block: string; count: number } | null = null): Planner {
    if (task.subgoals[0]?.gesture || task.subgoals[0]?.launchOnly) {
      return { async next() { return { kind: "give_up", reason: "单次操作已结束" }; } };
    }
    if (task.subgoals[0]?.search && !this.models?.roles.default && !this.models?.roles.execution_decision && !this.hooks.plannerFactory) {
      return { async next() { return { kind: "give_up", reason: "未能核实搜索页面，请检查手机上的搜索框和结果。" }; } };
    }
    const knowledge = prep.knowledge;
    const custom = this.hooks.plannerFactory?.({ task, knowledge, deviceId: req.deviceId }) ?? null;
    const manifest = this.hello!.primitiveManifest;
    const model = !custom && this.models ? new ModelPlanner({ router: new ModelRouter(this.models, piClient),
      allowLongPress: manifest.includes("act.longPress"), ...(memory ? { memory } : {}), ...(skills ? { skills } : {}) }) : null;
    const inner: Planner = model ?? {
      async next() {
        return { kind: "give_up", reason: "没有模型路由，playbook 走不通时无法继续" };
      },
    };
    const { params, template } = templateOf(req.taskText);
    // Machine-generated skills stay advisory. Only explicitly authored skills or verified navigation run directly.
    const local = !custom && !hit && req.origin === "chat" && !task.subgoals[0]?.launchOnly ? this.skillForTask(template, req.targetApp) : null;
    const promoted = !local && !custom && req.origin==="chat" && hit && this.hello
      ? eligibleSkills(knowledge,this.hello.dataDir,this.hello.hostVersion,"promoted").find(t=>t.playbook.id===hit.playbook.id) : null;
    const intent = navigationIntent(template);
    prep.navigation =
      !custom && req.origin === "chat" && !task.subgoals[0]?.launchOnly && req.targetApp && this.hello
        ? localTrials(knowledge, this.hello.dataDir, Date.now()).filter(
            (t) => t.ready && t.playbook.app === req.targetApp,
          )
        : [];
    const learned = prep.navigation.find((t) => {
      if (t.verifiedApp && req.appEnvironment?.version !== t.verifiedApp) return false;
      if (hit) return t.playbook.id === hit.playbook.id;
      if (
        t.verifiedApp &&
        t.playbook.outcomes.some((o) => o.appVersion) &&
        templateKey(t.playbook.template) === templateKey(template)
      )
        return true;
      return (
        !!intent &&
        t.playbook.id.startsWith("fragment-") &&
        t.playbook.template === "进入" + intent + "页" &&
        (!req.appEnvironment ||
          t.playbook.outcomes.some((o) => o.success && o.appVersion === req.appEnvironment?.version))
      );
    });
    const skill =
      local ??
      learned?.skill ??
      (promoted && { ...promoted.skill, environments: promoted.playbook.revision?.environments });
    const playback = { inner, pages: knowledge, navigator: startNavigatorFrom(knowledge, template), applies: (id: string) => id.startsWith("task") };
    if (skill) return new SkillPlanner({ skill, ...playback });
    if (!custom && hit) return new PlaybookPlanner({ playbook: hit.playbook, params, ...playback });
    if (!custom && model && this.hello) {
      const firstUse = firstUsePlanner(knowledge, this.hello.dataDir, this.hello.hostVersion, task, model);
      if (firstUse) return firstUse;
    }
    const route = manifest.includes("act.deeplink") && !custom && !task.subgoals[0]?.search ? searchDestination(task) : null;
    if (route && model) {
      if (!manifest.includes("device.searchTab")) delete route.category;
      return withSearchRoute(model, route);
    }
    return (
      custom ??
      model ?? {
        async next() {
          throw new Error("没有可用的规划方：既没有命中 playbook，也没有模型路由");
        },
      }
    );
  }

  private loopDeps(prep: Prepared, planner: Planner, req: RunStartRequest, signal: AbortSignal): LoopDeps {
    const endpoint = this.endpoint;
    const app = req.targetApp;
    const navigation = prep.navigation ?? [];
    return {
      writer: prep.tee,
      gateway: prep.gateway,
      rulebook: prep.rulebook,
      pending: prep.pending,
      observer: prep.observer,
      planner,
      notifier: {
        async leak(n) {
          endpoint.notify("run.event", { runId: req.runId, event: { type: "LeakNotification", what: n.what, target: n.target } });
          return true;
        },
      },
      now: () => Date.now(),
      newId: () => newPendingActionId(),
      autonomy: null,
      socialQuotaRemaining: 0,
      signal,
      discardLatePlan: req.origin === "chat",
      pages: prep.knowledge,
      appProfile: {
        sectionTabs: pkg => prep.knowledge.sectionTabs(pkg),
        pageHints: (pkg, fingerprint, env, screen, goal, now) => {
          const profile = prep.knowledge.pageHints(pkg, fingerprint, env, screen, goal, now);
          if (!navigation.length || !fingerprint || pkg !== app) return profile;
          const node = prep.knowledge.graph(pkg)?.matchNode(fingerprint);
          if (!node) return profile;
          const extra = navigationHints(navigation, node.id, env, screen, goal);
          return [...new Set([...profile, ...extra])];
        },
      },
      human: prep.human,
      // Ordinary chat tasks have no action-count budget. Explicit depth choices still provide a budget.
      maxStepsPerAttempt: req.origin === "chat" ? (req.budget.maxSteps ?? Number.MAX_SAFE_INTEGER) : 15,
      maxAttempts: 2,
      // 对话里由规划方明确求助。重试耗尽本身不足以要求用户接管或示范。
      ...(req.origin === "chat" || req.origin === "shadow" || req.origin === "revalidation" || this.hooks.knowledgeHelp === false ? { knowledgeHelp: false } : {}),
      budget: req.budget,
    };
  }

  /** 续跑：用**当时**的任务定义续做；找不到运行就如实回报，不编造结果。 */
  private async resume(runId: string, found: FoundRun | null, signal: AbortSignal): Promise<void> {
    if (!found) {
      if (this.active?.runId === runId) this.active = null;
      this.endpoint.notify("run.finished", {
        runId,
        outcome: "fail",
        result: `找不到运行 ${runId}，无法续跑`,
        selfReported: "unknown",
        lastSeen: [],
        steps: 0,
        cost: 0,
        prelimFailureTag: null,
      });
      return;
    }
    const { scope, started, deviceId } = found;
    const req: RunStartRequest = {
      runId,
      deviceId: deviceId ?? "",
      scope,
      taskText: started.task_text,
      targetApp: started.target_app,
      appEnvironment: started.app_environment,
      origin: started.origin ?? (started.trigger === "revalidation" ? "revalidation" : started.execute_task ? "chat" : "shadow"),
      brief: started.brief,
      readOnly: started.read_only,
      budget: started.budget ?? { maxSteps: 15 },
      playbookId: started.playbook_id,
      pendingActionId: started.pending_action_id,
      demonstrationRunId: null,
    };
    const prep = this.prepare(runId, req.deviceId, req.origin);
    const { task, hit } = this.buildTask(req, prep.knowledge);
    prep.observer.preferTree = !!task.subgoals[0]?.launchOnly || !this.models?.consent.screenshots;
    // 当时是哪种模式就按哪种续：不能因为今天命中了可信 playbook 就换掉
    task.mode = started.mode;
    task.trigger = started.trigger;
    const planner = this.buildPlanner(task, prep, req, hit);
    const loop = this.loopDeps(prep,planner,req,signal);
    this.attachVerifier(prep,req,loop,true);

    let result: Awaited<ReturnType<typeof runTask>> | null = null;
    let failure: string | null = null;
    let pendingActionId: string | null = null;
    try {
      const rec = await recoverRun(
        // 用 tee：恢复期间写的中断、补偿、续做事件也要推给宿主，不然宿主看不到发生了什么
        { root:prep.root, writer: prep.tee, gateway: prep.gateway, observer: prep.observer, pending: prep.pending, now: () => Date.now(), pages: prep.knowledge },
        scope,
        runId,
        { task, loop },
      );
      if (!rec) {
        this.reportFinished(prep, runId, scope, null, `运行 ${runId} 已经结束，不需要续跑`);
        return;
      }
      result = rec.resumed ?? null;
      if (rec.outcome === "returned_pending" && rec.plan.next.kind === "return_pending") pendingActionId = rec.plan.next.pendingActionId;
      if (rec.outcome === "ended_notify") failure = rec.outcomeUnknown ? UNKNOWN_OUTCOME : "超出续做窗口：只补偿并结束，未续做";
    } catch (e) {
      failure = failureText(e);
    }
    // An interrupted trajectory may be verified for delivery but is ineligible for learning.
    this.reportFinished(prep, runId, scope, result, failure, pendingActionId);
  }

  /** 用户确认待确认动作：只在原来的提交点提交一次，提交前按确认的内容核对屏幕。 */
  private async confirmPending(req: { pendingActionId: string; editedText?: string }): Promise<Record<string, unknown>> {
    if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
    const prep = this.prepare(`${req.pendingActionId}-submit`, "");
    const pa = prep.pending.get(req.pendingActionId);
    if (!pa) throw new RpcError(-32006, `找不到待确认动作：${req.pendingActionId}`);
    if (req.editedText !== undefined && req.editedText !== pa.intent.content) {
      // 改了内容就不是「确认原来那份」：哈希对不上，必须重新过守卫、重新确认
      throw new RpcError(-32007, "修改后的内容需要重新生成待确认动作（编辑提交尚未接线）");
    }
    const next = pa.confirm({ by: "user", at: new Date().toISOString() }, pa.intentHash, Date.now());
    prep.pending.save(pa);
    if (next.kind === "replay_host") {
      // 宿主动作的重放由宿主执行（契约 §3.3）：引擎只说回放什么，不代劳
      return { status: "confirmed", replay: { primitive: next.primitive, args: next.args } };
    }

    const original = readRun(prep.root, pa.scope, pa.runId).events.find((e) => e.event_id === pa.causationEventId);
    if (!original || original.type !== "ActionRequested") {
      throw new RpcError(-32008, `找不到待确认动作对应的原始动作请求：${pa.causationEventId}`);
    }
    const deviceId = original.device_id ?? "";
    const sub = submissionTask(
      pa,
      { primitive: original.payload.primitive, args: original.payload.args, target: original.payload.target },
      { runId: `${pa.runId}-submit`, scope: pa.scope, deviceId },
    );
    const submitReq: RunStartRequest = {
      runId: sub.task.runId,
      deviceId,
      scope: pa.scope,
      taskText: sub.task.taskText,
      origin: "shadow",
      budget: { maxSteps: 3 },
    };
    const subPrep = this.prepare(sub.task.runId, deviceId);
    let result: Awaited<ReturnType<typeof runTask>> | null = null;
    let failure: string | null = null;
    try {
      result = await runTask(this.loopDeps(subPrep, sub.planner, submitReq, new AbortController().signal), sub.task);
    } catch (e) {
      failure = failureText(e);
    }
    this.reportFinished(subPrep, sub.task.runId, pa.scope, result, failure);
    return { status: "confirmed", submissionRunId: sub.task.runId };
  }

  private rejectPending(req: { pendingActionId: string }): Record<string, unknown> {
    if (!this.hello) throw new RpcError(-32002, "还没有握手：先发 engine.hello");
    const prep = this.prepare(`${req.pendingActionId}-reject`, "");
    const pa = prep.pending.get(req.pendingActionId);
    if (!pa) throw new RpcError(-32006, `找不到待确认动作：${req.pendingActionId}`);
    pa.reject({ by: "user", at: new Date().toISOString() }, Date.now());
    prep.pending.save(pa);
    return { status: "rejected" };
  }

  /**
   * 复用回写（方案第 6、7 节）：命中流程的执行模式运行结束后，把结果记进知识库。
   * 没有这一步，可信流程会一直停在晋升时的分数——成功不加样本、失败不扣分。
   * 同一次运行只记一次（按 runId 去重）；不满足条件的原因也发给宿主，别让「没记」无声无息。
   */
  private async recordReuse(
    prep: Prepared, req: RunStartRequest, result: Awaited<ReturnType<typeof runTask>>,
    review?: Awaited<ReturnType<ModelJudge["review"]>>,
  ): Promise<void> {
    const { runId, scope } = req;
    const events = readRun(prep.root, scope, runId).events;
    const started = events.find((e) => e.type === "RunStarted");
    const playbookId = started?.type === "RunStarted" ? started.payload.playbook_id : null;
    let feedback: ReturnType<typeof recordReuseOutcome>;
    try {
      if (req.origin === "shadow") {
        feedback = { recorded: false, playbookId, reason: playbookId ? "影子运行不回写" : "影子运行没有命中流程，不回写" };
      } else if (review?.unavailable || review?.uncertain) {
        feedback = { recorded: false, playbookId, reason: "核验不可用，不计入流程成败" };
      } else {
        feedback = recordReuseOutcome({ store: prep.knowledge, events, runId, now: Date.now() });
        recordFirstUse(prep.knowledge, this.hello!.dataDir, this.hello!.hostVersion, events, Date.now());
        // 只消费本轮已经取得的裁判结论。不得从旧轨迹取证或再次调用模型。
        if (req.origin === "chat" && result.outcome === "success" && review?.pass) {
          await abstractAll({
            only: { scope, runId }, trajectoryRoot: prep.root, store: prep.knowledge,
            ledger: ProcessedLedger.open(join(this.hello!.dataDir, "evolution", "processed.json")),
            review: { review: async () => review }, now: Date.now(),
          });
        }
      }
    } catch {
      // 经验写盘失败不能吞掉终态，更不能因此重做手机动作。
      feedback = { recorded: false, playbookId, reason: "知识写入失败" };
    }
    this.endpoint.notify("run.event", { runId, event: { type: "ReuseRecorded", ...feedback } });
  }

  /** 按轨迹里的结束事件回报；没有结束事件就如实说明，不编造成功。 */
  private reportFinished(
    prep: Prepared,
    runId: string,
    scope: Scope,
    result: Awaited<ReturnType<typeof runTask>> | null,
    failure: string | null,
    pendingActionId?: string | null,
    learningPending = false,
  ): void {
    const events = readRun(prep.root, scope, runId).events;
    const finished = [...events].reverse().find((e) => e.type === "RunFinished");
    // run.start 重用旧 ID 时 writer 会拒绝，不能把上次的成功当成本次结果。
    const fin = result && finished?.type === "RunFinished" ? finished.payload : null;
    const pending = pendingActionId ?? result?.pendingActionId ?? null;
    const done = {
      runId,
      outcome: fin?.outcome ?? "fail",
      result: failure ?? result?.reason ?? (fin ? "运行结束" : "运行没有写出结束事件"),
      selfReported: fin?.self_reported ?? "unknown",
      ...(learningPending ? {learningPending:true} : {}),
      ...(result?.progress ? {progress:result.progress} : {}),
      lastSeen: prep.observer.lastSeen,
      steps: fin?.steps ?? 0,
      cost: fin?.cost ?? 0,
      ...(pending ? { pendingActionId: pending, pendingContent: prep.pending.get(pending)?.intent.content ?? "" } : {}),
      ...(result?.pendingWord ? { pendingWord: result.pendingWord } : {}),
      prelimFailureTag: fin?.prelim_failure_tag ?? null,
    };
    assertMessage("run.finished", done);
    // The host can resume synchronously on receipt, before promise cleanup runs.
    if (this.active?.runId === runId) this.active = null;
    this.endpoint.notify("run.finished", done);
    if (this.human === prep.human) this.human = null;
  }

  /** 写轨迹的同时把事件推给宿主。 */
  private teeWriter(writer: TrajectoryWriter, runId: string): TrajectoryWriter {
    const endpoint = this.endpoint;
    const routes = new Map<string, { bundle: string; id: string }>();
    return new Proxy(writer, {
      get: (target, prop, receiver) => {
        if (prop === "append") {
          return (draft: Parameters<TrajectoryWriter["append"]>[0]) => {
            const event = target.append(draft) as AnyTrajectoryEvent;
            switch (event.type) {
              case "ActionRequested": {
                const ref = event.payload.replay;
                if (ref?.bundle_id) routes.set(event.event_id, { bundle: ref.bundle_id, id: ref.id });
                lensEvent(event.type, event.payload.primitive);
                break;
              }
              case "GuardDecided": lensEvent(event.type, event.payload.verdict); break;
              case "ActionExecuted": {
                const route = event.causation_id && routes.get(event.causation_id);
                if (route && event.payload.ok) lensPublicRoute(route.bundle, route.id);
                lensEvent(event.type, event.payload.ok ? "成功" : "失败");
                break;
              }
              case "RunFinished": lensEvent(event.type, event.payload.outcome); break;
            }
            endpoint.notify("run.event", { runId, event });
            return event;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

/**
 * 人工通道（契约 §3.2 `assistance.request` / `assistance.answer`）：
 * 引擎把「需要人」交给宿主，宿主负责通知用户与收集答复；等待期间引擎只做观察，
 * 规则检测到关口解除（`Observation.environment`）也照样算完成。
 */
export class RpcHumanChannel implements HumanChannel {
  readonly runId: string;
  private readonly endpoint: RpcEndpoint;
  private readonly timeoutS: number;
  private readonly queue: string[] = [];
  private waiter: ((answer: string) => void) | null = null;

  constructor(endpoint: RpcEndpoint, runId: string, timeoutS = 1800) {
    this.endpoint = endpoint;
    this.runId = runId;
    this.timeoutS = timeoutS;
  }

  private sequence = 0;
  private pending?: { id: string; canSkip: boolean };

  answer(text: string, requestId?: string): boolean {
    if (!this.pending || requestId !== this.pending.id ||
        !(text === "done" || text === "cancel" || (text === "skip" && this.pending.canSkip))) return false;
    this.pending = undefined;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(text);
    } else {
      this.queue.push(text);
    }
    return true;
  }

  async notify(req: { runId: string; timeoutMs?: number; kind: "security" | "knowledge" | "clarify"; what: string; why: string; completionCondition: string }): Promise<string[]> {
    const requestId = this.runId + ":" + ++this.sequence;
    this.pending = { id: requestId, canSkip: req.kind === "clarify" };
    this.queue.length = 0;
    const payload = {
      requestId,
      runId: req.runId,
      kind: req.kind,
      what: req.what,
      why: req.why,
      completionCondition: req.completionCondition,
      timeoutS: req.timeoutMs === undefined ? this.timeoutS : Math.ceil(req.timeoutMs / 1000),
      notifyTargets: ["host"],
    };
    assertMessage("assistance.request", payload);
    const reply = (await this.endpoint.request("assistance.request", payload)) as { targets?: string[] } | null;
    return reply?.targets ?? ["host"];
  }

  async wait(
    check: () => Promise<boolean>,
    timeoutMs: number,
  ): Promise<{ outcome: AssistanceOutcome; detectedBy: "rule" | "user" }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (await check() && this.pending) {
          this.pending = undefined;
          return { outcome: "completed", detectedBy: "rule" };
        }
      } catch (error) {
        // During a handover the host suspends observation until the user gives the phone back.
        if (!(error instanceof RpcError && error.code === RPC_ERRORS.refused &&
            (error.data as { kind?: string } | undefined)?.kind === "takeover")) throw error;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        this.pending = undefined;
        return { outcome: "timeout", detectedBy: "rule" };
      }
      const answer = await this.takeAnswer(Math.min(1000, left));
      if (answer !== null) {
        return { outcome: answer === "cancel" ? "cancelled" : answer === "skip" ? "skipped" : "completed", detectedBy: "user" };
      }
    }
  }

  private takeAnswer(ms: number): Promise<string | null> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter === onAnswer) this.waiter = null;
        resolve(null);
      }, ms);
      // A pending decision must live long enough to report a timeout to the host.
      const onAnswer = (answer: string): void => {
        clearTimeout(timer);
        resolve(answer);
      };
      this.waiter = onAnswer;
    });
  }
}

/** 周期上报适配器：把脱敏包作为 `feedback.evolution` 请求交给宿主，宿主只落盘/转交（引擎不发 HTTP）。 */
class RpcTrajectoryReporter implements TrajectoryReporter {
  private readonly endpoint: RpcEndpoint;
  private readonly timeoutMs: number | undefined;

  constructor(endpoint: RpcEndpoint, timeoutMs?: number) {
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
  }

  async enqueueOrUpload(pkg: TelemetryPackage): Promise<"queued" | "uploaded" | "disabled"> {
    const payload = { packageId: pkg.packageId, createdAt: pkg.createdAt, schema: pkg.schema, package: pkg };
    assertMessage("feedback.evolution", payload);
    let raw: unknown;
    try {
      raw = await this.endpoint.request("feedback.evolution", payload, this.timeoutMs);
    } catch {
      return "queued"; // 宿主拒绝或超时：只留在本地，不触发任务重试或设备动作
    }
    assertMessage("feedback.evolution.result", raw);
    const r = raw as { accepted?: boolean; reason?: string };
    return r.accepted === true ? "uploaded" : "queued";
  }
}

/** 观察：拿原始帧，解析在引擎里做（契约 §2.1）。 */
class RpcObserver implements Observer {
  private readonly endpoint: RpcEndpoint;
  private readonly deviceId: string;
  private readonly timeoutMs: number | undefined;
  private readonly perception = new Perception();
  /** 最近一屏的文字：宿主卡片要显示「最后看到什么」。 */
  lastSeen: string[] = [];

  preferTree = false;
  allowVision = false;
  private needsImage = false;

  requireVision(): boolean {
    if (!this.allowVision || !this.needsImage) return false;
    this.preferTree = false;
    this.needsImage = false;
    return true;
  }
  private readonly treeFrames: boolean;
  private readonly runId: string;
  readonly waitFor?: Observer["waitFor"];
  readonly prepareTap?: Observer["prepareTap"];

  constructor(endpoint: RpcEndpoint, deviceId: string, runId: string, manifest: readonly string[], timeoutMs?: number) {
    this.endpoint = endpoint;
    this.deviceId = deviceId;
    this.runId = runId;
    this.treeFrames = manifest.includes("device.treeFrame");
    if (manifest.includes("device.prepareTap")) {
      this.prepareTap = candidate => {
        if (!candidate.target?.bounds || candidate.args.x !== undefined || candidate.args.longPress) return;
        const action = toHostAction(candidate.primitive, candidate.args, candidate.target);
        if (action?.kind !== "tap") return;
        const payload = { deviceId, runId, action };
        assertMessage("device.prepareTap", payload);
        void endpoint.request("device.prepareTap", payload, 2000)
          .then(reply => assertMessage("device.prepareTap.result", reply)).catch(() => {});
      };
    }
    if (this.treeFrames && manifest.includes("device.waitUntil")) {
      this.waitFor = async (condition, timeout) => (await this.wait(condition, timeout)).observation;
    }
    this.timeoutMs = timeoutMs;
  }

  async wait(condition: unknown, timeoutMs: number) {
    const payload = { deviceId: this.deviceId, runId: this.runId, condition, timeoutMs,
      ...(this.treeFrames ? { returnFrame: true } : {}) };
    assertMessage("device.waitUntil", payload);
    const started = performance.now();
    const raw = await this.endpoint.request("device.waitUntil", payload, timeoutMs + 1500);
    assertMessage("device.waitUntil.result", raw);
    const { status, ms, polls, observation } = raw as { status: string; ms: number; polls: number; observation?: unknown };
    this.needsImage = !!observation;
    return { status, ms, polls, observation: observation ? this.parse(observation, started) : undefined };
  }

  async observe(): Promise<Observation> {
    const started = performance.now();
    const mode = this.preferTree && this.treeFrames ? "tree" : "both";
    this.needsImage = mode === "tree";
    const raw = await this.endpoint.request("device.observe", { deviceId: this.deviceId, mode }, this.timeoutMs);
    return this.parse(raw, started);
  }

  private parse(raw: unknown, started: number): Observation {
    assertMessage("device.observe.result", raw);
    const r = raw as import("./backend.ts").RawObservation;
    const obs = this.perception.observe({
      treeXml: r.treeXml,
      pkg: r.package,
      activity: r.activity,
      png: r.pngB64 ? new Uint8Array(Buffer.from(r.pngB64, "base64")) : null,
      screen: r.screen,
      environment: r.environment ?? null,
    });
    const at = /^\d+$/.test(r.at) ? Number(r.at) : Date.parse(r.at);
    if (r.windowId !== undefined && Number.isSafeInteger(r.windowId) && r.windowId >= 0) obs.windowId = r.windowId;
    const { screencapMs, dumpMs, foregroundMs, totalMs } = r.timings;
    if (r.stream && obs.raw?.png) obs.stream = { frameAtMs: r.stream.frameAtMs, skewMs: r.stream.skewMs };
    obs.timings = {
      ...(Number.isSafeInteger(at) && at > 0 ? { startedAtMs: at } : {}),
      screencapMs, dumpMs, foregroundMs, totalMs,
      roundTripMs: Math.round(performance.now() - started),
    };
    this.lastSeen = obs.texts.slice(0, 20);
    return obs;
  }
}

/** 执行：只发原语请求，进程里没有 adb（契约 §0.4）。 */
class RpcExecutor implements Executor {
  private readonly endpoint: RpcEndpoint;
  private readonly deviceId: string;
  private readonly runId: string;
  private readonly timeoutMs: number | undefined;

  private readonly manifest: readonly string[];

  private readonly observer: RpcObserver;

  constructor(endpoint: RpcEndpoint, deviceId: string, runId: string, manifest: readonly string[], observer: RpcObserver, timeoutMs?: number) {
    this.observer = observer;
    this.manifest = manifest;
    this.endpoint = endpoint;
    this.deviceId = deviceId;
    this.runId = runId;
    this.timeoutMs = timeoutMs;
  }

  async execute(
    primitive: string,
    args: Record<string, unknown>,
    target: Parameters<Executor["execute"]>[2],
    actionId?: string,
  ): Promise<ExecResult> {
    if (primitive === "act.wait") {
      if (args["condition"] && this.manifest.includes("device.waitUntil")) {
        try {
          const { status, ms, polls, observation } = await this.observer.wait(args.condition, Number(args.timeoutMs ?? 5000));
          const notes = [`等待条件检查 ${polls} 次，耗时 ${ms} 毫秒`];
          if (status === "matched") return { ok: true, error: null, ms, notes, observation };
          const suggestion = status === "device_unauthorized" ? "请在手机上确认调试授权" :
            status === "device_offline" ? "请重新连接手机" : "请重新观察手机，核对当前页面";
          return { ok: false, error: `等待条件未满足（${status}）`, errorCode: status, ms, notes, suggestion };
        } catch (e) {
          return { ok: false, error: failureText(e), errorCode: "wait_unavailable" };
        }
      }
      // 老宿主沿用短等待，交回新画面判断条件。
      const ms = Math.min(Number(args["ms"] ?? 1000), 10_000);
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, error: null };
    }
    const action = toHostAction(primitive, args, target);
    if (!action) return { ok: false, error: `协议里没有这个原语：${primitive}` };
    if (action["kind"] === "longPress" && !this.manifest.includes("act.longPress")) return { ok: false, error: "当前宿主不支持长按" };
    if (action["kind"] === "navigate" && !this.manifest.includes("act.deeplink")) return { ok: false, error: "当前宿主不支持应用直达" };
    const payload = { deviceId: this.deviceId, runId: this.runId, actionId: actionId ?? newPendingActionId(), action };
    assertMessage("device.act", payload);
    let r: ExecResult;
    try {
      const raw = await this.endpoint.request("device.act", payload, this.timeoutMs);
      assertMessage("device.act.result", raw);
      r = raw as ExecResult;
    } catch (e) {
      // 超时、断线和不可解析的回执都无法证明手机没有执行动作。
      return { ok: false, outcomeUnknown: true, errorCode: "receipt_unavailable", error: failureText(e) };
    }
    return {
      ok: r.ok,
      error: r.error ?? null,
      ...(r.outcomeUnknown ? { outcomeUnknown: true } : {}),
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
      ...(r.suggestion ? { suggestion: r.suggestion } : {}),
      ...(r.ms !== undefined ? { ms: r.ms } : {}),
      ...(r.preflightMs !== undefined ? { preflightMs: r.preflightMs } : {}),
      ...(r.dispatchAtMs !== undefined ? { dispatchAtMs: r.dispatchAtMs } : {}),
      ...(r.firstChangeMs !== undefined ? { firstChangeMs: r.firstChangeMs } : {}),
      ...(r.control ? { control: r.control } : {}),
      ...(r.via ? { via: r.via } : {}),
      ...(r.notes?.length ? { notes: r.notes } : {}),
      ...(r.gate ? { gate: r.gate } : {}),
      ...(r.blocked ? { blocked: r.blocked } : {}),
    };
  }
}

/**
 * 引擎原语 → 协议动作。协议里定义的是「做什么」，不是 adb 命令：
 * 宿主可以把 tap 实现成 adb、scrcpy 或云机，引擎不关心。
 */
function toHostAction(
  primitive: string,
  args: Record<string, unknown>,
  target: Parameters<Executor["execute"]>[2],
): Record<string, unknown> | null {
  const t = target
    ? { text: target.text, desc: target.content_desc, resource_id: target.resource_id, bounds: target.bounds, ...(target.locator ? { locator: target.locator } : {}) }
    : undefined;
  switch (primitive) {
    case "act.deeplink": {
      // 历史页面图只允许已知的无参搜索入口；其余路由交给页面导航回退。
      const app = args["package"];
      if (app === "com.xingin.xhs" && (args["destination"] === "search" || args["uri"] === "xhsdiscover://search/recommend")) {
        return { kind: "navigate", package: app, destination: "search" };
      }
      if (app === "com.ss.android.ugc.aweme" && args["destination"] === "search_results" && typeof args["keyword"] === "string") {
        return { kind: "navigate", package: app, destination: "search_results", keyword: args["keyword"] };
      }
      return null;
    }
    case "act.tap":
      if (args.searchSubmit === true) return { kind: "tap", target: t, searchSubmit: true };
      if (args["category"] && args["keyword"]) {
        return { kind: "tap", target: t, searchTab: { keyword: args["keyword"], category: args["category"] } };
      }
      return { kind: args["longPress"] === true ? "longPress" : "tap", ...(args["x"] !== undefined ? { x: args["x"], y: args["y"] } : {}), ...(t ? { target: t } : {}) };
    case "act.swipe":
      return { kind: "swipe", x1: args["x1"], y1: args["y1"], x2: args["x2"], y2: args["y2"], durationMs: args["durationMs"] ?? 300,
        ...(args["container"] ? { container: args["container"] } : {}) };
    case "act.input":
      return { kind: "text", text: String(args["text"] ?? "") };
    case "act.clear_input":
      return { kind: "text", text: "", clear: true };
    case "act.key":
      return { kind: "key", key: String(args["key"] ?? "") };
    case "act.back":
      return { kind: "back" };
    case "act.home":
      return { kind: "home" };
    case "act.launch":
      return { kind: "launch", package: args["package"], clear_task: args["clear_task"] === true };
    case "act.force_stop":
      return { kind: "stop", package: args["package"] };
    default:
      return null;
  }
}

interface AndroidPlan {
  app: string; activity: string; treeXml: string; screen: { width: number; height: number };
  operation: "scroll" | "search" | "input" | "enter" | "category" | "explore_search";
  category?: string;
  bounds?: number[]; direction?: "up" | "down" | "left" | "right"; keyword?: string;
}

/** 外部工具只有受限的语义请求。按当前树生成动作，宿主派发时再次核对。 */
async function planReadOnly(req: AndroidPlan, rulebook: RuleBook) {
  const obs = new Perception().observe({ pkg: req.app, activity: req.activity, treeXml: req.treeXml, screen: req.screen, png: null });
  if (!obs.fingerprint || obs.popup || obs.popupDismiss || obs.captureBlocked) return null;
  const xhs = req.app === "com.xingin.xhs";
  const query = req.keyword;
  const validQuery = query && query.trim() && [...query].length <= 100 && !/[\x00-\x1f\x7f]/.test(query);
  const target = req.operation === "explore_search" ? exploreTarget(obs) : req.operation === "category" ? categoryTarget(obs, query, req.category) : null;
  let primitive: string;
  let args: Record<string, unknown>;
  if (req.operation === "scroll") {
    const matches = obs.elements?.filter(e => e.scrollable && e.enabled !== false &&
      req.bounds?.length === 4 && e.bounds.every((v, i) => req.bounds![i] === v));
    if (matches?.length !== 1 || obs.inputFocused || !req.direction) return null;
    const pixels = containerSwipe({ ...obs, screen: req.screen }, matches[0]!, req.direction);
    if (!pixels) return null;
    primitive = "act.swipe";
    args = pixels;
  } else if (req.operation === "explore_search") {
    if (!target || query !== undefined || req.category !== undefined) return null;
    primitive = "act.tap";
    args = {};
  } else if (req.operation === "category") {
    if (!validQuery || !target) return null;
    primitive = "act.tap";
    args = {};
  } else if (req.operation === "search") {
    if (obs.inputFocused || (!xhs && (req.app !== "com.ss.android.ugc.aweme" || !validQuery))) return null;
    primitive = "act.deeplink";
    args = xhs ? { package: req.app, destination: "search" } : { package: req.app, destination: "search_results", keyword: query };
  } else {
    if (!xhs || !validQuery || !req.activity.endsWith(".GlobalSearchActivity") || !obs.inputFocused ||
        obs.elements?.filter(e => e.editable && e.focused && e.enabled !== false).length !== 1) return null;
    if (req.operation === "input") {
      if (obs.composerText) return null;
      primitive = "act.input";
      args = { text: query };
    } else {
      if (obs.composerText !== query) return null;
      primitive = "act.key";
      args = { key: "ENTER" };
    }
  }
  const guard = new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 });
  const decision = await guard.evaluate({ primitive, channel: target ? "L1" : "L0", args, target, targetKey: null, app: req.app,
    pageTexts: obs.texts, activity: req.activity, inputFocused: obs.inputFocused, pageKind: obs.pageKind },
    { mode: "execution", stopAtCommit: true, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0 });
  if (decision.verdict !== "allow" || decision.riskTier !== "R0" || (decision.uncertain && primitive !== "act.swipe")) return null;
  return toHostAction(primitive, args, target);
}

/** 起一个引擎端点：从给定的输入输出走 RPC（生产入口与测试共用）。 */
export function createEngine(input: Readable, output: Writable, hooks: EngineHooks = {}): Engine {
  return new Engine(new RpcEndpoint(input, output), hooks);
}
