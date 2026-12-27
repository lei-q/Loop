import { createHash } from "node:crypto";
import { Perception } from "../device/perception.ts";
import { RankedResults, rankedRequest } from "./ranked-results.ts";
import type { PrimitiveGateway } from "../governance/gateway.ts";
import type { PendingActionRepository } from "../governance/pending-action.ts";
import type { Payloads, Scope } from "../trajectory/events.ts";
import { listRuns, listScopes, readBlob, readRun, type TrajectoryWriter } from "../trajectory/writer.ts";
import { compensateAndVerify, runTask, type LoopDeps, type Observer, type RunResult, type TaskSpec } from "./loop.ts";
import type { PageIndex } from "./knowledge-adapters.ts";
import type { NavigationKnowledge } from "./navigation.ts";
import { RESUME_WINDOW_MS, RunRecorder, type RecoveryPlan } from "./run.ts";

export interface SweptRun {
  runId: string;
  /** aborted：已标为中断并以 aborted 结束；needs_recovery：已标为中断，但要先补偿或续做，留待接上设备时恢复。 */
  result: "aborted" | "needs_recovery";
  plan: RecoveryPlan;
  /** 运行所属作用域与设备：恢复只能在同一作用域、同一台设备上做，否则补偿会落到别的设备上。 */
  scope: Scope;
  deviceId: string | null;
}

/**
 * 清理没有正常结束的运行（进程被 Ctrl-C、崩溃、设备断开）：相当于“重启后发现运行没有正常结束”（D-12）。
 * 只处理停摆超过 staleMs 的运行（避免误伤另一个进程里正在跑的运行；等人协助时观察会持续写入，不会被当成停摆）。
 * 先补写 RunInterrupted，再看恢复计划：不需要补偿、计划是结束的，直接以 aborted 结束；
 * 需要补偿或可以续做的，只标为中断，留给能操作设备的恢复流程。
 */
export function sweepUnfinished(root: string, writer: TrajectoryWriter, opts: { now: number; staleMs?: number }): SweptRun[] {
  const staleMs = opts.staleMs ?? RESUME_WINDOW_MS;
  const out: SweptRun[] = [];
  for (const scope of listScopes(root)) {
    for (const runId of listRuns(root, scope)) {
      const { events } = readRun(root, scope, runId);
      if (events.length === 0 || events.some((e) => e.type === "RunFinished")) continue;
      const rec = RunRecorder.resume(root, writer, scope, runId);
      if (rec.run.status !== "interrupted" && opts.now - rec.run.lastEventAt < staleMs) continue;
      rec.markInterrupted(opts.now);
      const plan = rec.run.recoveryPlan(opts.now)!;
      if (plan.compensations.length === 0 && plan.next.kind === "end") {
        const cost = events.reduce((n, e) => n + (e.type === "ModelCalled" ? e.payload.cost : 0), 0);
        const payload: Payloads["RunFinished"] = { outcome: "aborted", self_reported: "unknown", steps: rec.run.executedSteps, cost, prelim_failure_tag: null };
        rec.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload });
        out.push({ runId, result: "aborted", plan, scope, deviceId: events[0]!.device_id });
      } else {
        out.push({ runId, result: "needs_recovery", plan, scope, deviceId: events[0]!.device_id });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 恢复：接上设备后，按恢复计划补偿，再续做、结束或退回待确认（D-12）
// ---------------------------------------------------------------------------

export interface RecoveryDeps {
  root: string;
  writer: TrajectoryWriter;
  /** 补偿同样只经原语网关，并按当前页面重新审查。 */
  gateway: PrimitiveGateway;
  observer: Observer;
  pending: PendingActionRepository;
  now(): number;
  /** 导航知识与页面索引：逆操作“返回”回不到原页面时按路径走回，并按页面图节点判断是否回到原页面。 */
  navigation?: NavigationKnowledge;
  pages?: PageIndex;
}

export interface RecoveryResult {
  runId: string;
  outcomeUnknown?: boolean;
  plan: RecoveryPlan;
  compensated: number;
  /** 补偿失败的动作（请求事件 ID），需要告知用户。 */
  compensationFailed: string[];
  /**
   * ended：以 aborted 结束；ended_notify：超出续做窗口，以 aborted 结束并告知已完成的子目标；
   * returned_pending：提交任务，待确认动作退回待确认后结束；resumed：已续做，见 resumed 结果。
   */
  outcome: "ended" | "ended_notify" | "returned_pending" | "resumed";
  acceptedSubgoals: string[];
  resumed?: RunResult;
}

/** 只从原任务可校验的控件树重建清单。截图补录的缺项需要重新取证。 */
function restoreLists(root: string, task: TaskSpec) {
  const lists = new Map<string, RankedResults>();
  if (!task.targetApp) return lists;
  for (const spec of task.subgoals) {
    const request = spec.plannerMayAccept && rankedRequest(spec.description);
    if (request) lists.set(spec.id, new RankedResults(request));
  }
  if (!lists.size) return lists;
  const {events, corruptLines} = readRun(root, task.scope, task.runId);
  if (corruptLines) throw Error("清单轨迹不完整，请重新核对首屏");
  const perception = new Perception();
  let previous: string | undefined;
  let errorCode: string | undefined;
  for (const event of events) {
    const list = lists.get(event.subgoal_id?.split("#")[0] ?? "");
    if (!list) continue;
    if (event.type === "ActionRequested") {
      previous = event.payload.primitive;
      errorCode = undefined;
    }
    if (event.type === "ActionExecuted" && !event.payload.ok) errorCode = event.payload.error_code;
    if (event.type !== "ObservationTaken") continue;
    const frame = event.payload;
    if (!frame.screen_visible || frame.package !== task.targetApp || !frame.tree) continue;
    const bytes = readBlob(root, task.scope, frame.tree);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== frame.tree.sha256) {
      throw Error("原清单缺少可核对的页面记录，请重新核对首屏");
    }
    const obs = perception.observe({treeXml:new TextDecoder().decode(bytes),pkg:frame.package,
      activity:frame.activity,screen:frame.screen ?? null,png:null});
    list.observe(obs, previous, event.seq ?? undefined, errorCode);
    previous = undefined;
    errorCode = undefined;
  }
  return lists;
}

/**
 * 恢复一次中断的运行（还没标为中断的会先补写 RunInterrupted）。
 * 续做需要原来的任务定义（子目标的验收规则是代码，不在轨迹里）：给了 resume 就续做，没给就按“超出窗口”结束并告知。
 */
export async function recoverRun(
  deps: RecoveryDeps,
  scope: Scope,
  runId: string,
  resume?: { task: TaskSpec; loop: LoopDeps },
): Promise<RecoveryResult | null> {
  const rec = RunRecorder.resume(deps.root, deps.writer, scope, runId);
  if (rec.run.status === "finished") return null;
  if (resume && (resume.task.runId !== rec.run.runId || resume.task.deviceId !== rec.run.deviceId ||
      resume.task.targetApp !== rec.run.targetApp || resume.task.taskText !== rec.run.taskText ||
      resume.task.scope.kind !== rec.run.scope.kind || (resume.task.scope.kind === "account" &&
        (rec.run.scope.kind !== "account" || resume.task.scope.account_id !== rec.run.scope.account_id)))) {
    throw Error("续做的任务、账号或设备不匹配");
  }
  rec.markInterrupted(deps.now());
  const plan = rec.run.recoveryPlan(deps.now())!;
  const accepted = rec.run.acceptedSubgoals;

  // 1. 补偿（按执行的逆序），失败的照样记下，不阻塞后续
  const failed: string[] = [];
  let compensated = 0;
  for (const c of plan.compensations) {
    if (await compensateAndVerify(deps, rec, c)) compensated++;
    else failed.push(c.actionEventId);
    if (rec.run.outcomeUnknown) break;
  }
  if (plan.compensations.length > 0 && !rec.run.outcomeUnknown) {
    rec.record({ type: "CompensationCompleted", source: "execution", causation_id: null, subgoal_id: null, payload: { total: plan.compensations.length, failed } });
  }
  const base = { runId, plan, compensated, compensationFailed: failed, acceptedSubgoals: accepted };

  const end = (): void => {
    const events = readRun(deps.root, scope, runId).events;
    const cost = events.reduce((n, e) => n + (e.type === "ModelCalled" ? e.payload.cost : 0), 0);
    const payload: Payloads["RunFinished"] = { outcome: "aborted", self_reported: "unknown", steps: rec.run.executedSteps, cost, prelim_failure_tag: null };
    rec.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload });
  };

  // 2. 按计划收尾
  if (rec.run.outcomeUnknown) {
    end();
    return { ...base, outcome: "ended_notify", outcomeUnknown: true };
  }
  switch (plan.next.kind) {
    case "end":
      end();
      return { ...base, outcome: "ended" };
    case "end_and_notify":
      end();
      return { ...base, outcome: "ended_notify", ...(rec.run.committedBeforeInterruption ? {outcomeUnknown:true} : {}) };
    case "return_pending": {
      const pa = plan.next.pendingActionId ? deps.pending.get(plan.next.pendingActionId) : undefined;
      if (pa && pa.status === "confirmed") {
        pa.returnToPending("interrupted");
        deps.pending.save(pa);
      }
      end();
      return { ...base, outcome: "returned_pending" };
    }
    case "resume": {
      if (!resume) {
        end();
        return { ...base, outcome: "ended_notify" };
      }
      const lists = restoreLists(deps.root, resume.task);
      rec.record({ type: "RunResumed", source: "execution", causation_id: null, subgoal_id: null, payload: { from_subgoal_id: plan.next.afterSubgoalId ?? "" } });
      const resumed = await runTask(resume.loop, resume.task, { resume: rec, lists });
      return { ...base, outcome: "resumed", resumed };
    }
  }
}
