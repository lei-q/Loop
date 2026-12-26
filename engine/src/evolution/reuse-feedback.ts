import { inconclusive, failedAfterReplay } from "../trajectory/learning-evidence.ts";
import { matchesStep } from "../knowledge/revision.ts";
import type { Playbook } from "../knowledge/playbook.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { environmentIssues, runEnvironment } from "./abstraction.ts";

/**
 * 执行模式的复用回写（方案第 6、7 节）：一次运行结束后，把它对命中的那条 playbook 的结果写回知识库。
 *
 * 没有这一步，可信流程会一直保持“可信”：运行成功不会加样本，运行失败也不会扣分，
 * 流程在某次改版后失效了也看不出来（真机：连续 5 次复用成功，置信度一直停在晋升时的 0.8571）。
 *
 * 判定只用轨迹里已有的事实，不额外调用模型：
 * - 没有命中流程、或知识库里没有这条流程：不记。
 * - 有环境关口（输入法被切走、安全协助）：不记，环境扭曲过的路线不算在流程头上。
 * - 照着流程走完了全部步骤、终点核对通过：成功。
 * - 只走了一部分（中途交给模型）、某一步执行失败或被守卫拦下、运行结果不是成功：失败。
 *
 * 成功记 judged: run_verified——这条流程仍然有效的验证结果，不产生新页面、新边或新流程；
 * 失败不需要裁判（与离线入库时记失败的口径一致）。
 * 同一次运行重复回写只记一次，靠结果里的 runId 去重。
 */

export interface ReuseFeedback {
  playbookId: string | null;
  recorded: "success" | "failure" | false;
  reason: string;
}

type Resolve = (app: string, fingerprint: string, sketch: number[] | undefined, activity: string) => string | null;

export function recordReuseOutcome(opts: {
  store: KnowledgeStore;
  events: readonly AnyTrajectoryEvent[];
  runId: string;
  now: number;
  /** 指纹换节点；默认查知识库的页面图。 */
  resolve?: Resolve;
}): ReuseFeedback {
  const { store, events, runId, now } = opts;
  const resolve: Resolve = opts.resolve ?? ((app, fp, sk, act) => store.lookup(app, fp, sk, act)?.nodeId ?? null);

  const started = events.find((e) => e.type === "RunStarted");
  const playbookId = started && started.type === "RunStarted" ? started.payload.playbook_id : null;
  if (!playbookId) return { playbookId: null, recorded: false, reason: "这次运行没有命中流程" };
  // 只有执行模式才是“照着流程做”。学习模式（含中途降级）的运行由离线复核入库，这里记会重复计数
  if (started && started.type === "RunStarted" && started.payload.mode !== "execution") return { playbookId, recorded: false, reason: "这次运行不是执行模式" };
  if (events.some((e) => e.type === "ModeDowngraded")) return { playbookId, recorded: false, reason: "运行中途降级为学习模式，留给离线复核" };

  const pb = store.playbook(playbookId);
  if (!pb) return { playbookId, recorded: false, reason: `知识库里没有这条流程（${playbookId}）` };

  if (pb.outcomes.some((o) => o.runId === runId)) return { playbookId, recorded: false, reason: "这次运行的结果已经记过" };

  const env = environmentIssues(events);
  if (env.length > 0) return { playbookId, recorded: false, reason: `有环境问题，不算在流程头上：${env.join("、")}` };

  const finished = events.find((e) => e.type === "RunFinished");
  // 中止不是对流程的结论：用户停止、预算耗尽、进程被杀，都没说明这条流程还行不行。
  // 记成失败会让一次 Ctrl-C 就扣掉一条可信流程的分数，这是错的。
  if (finished?.type === "RunFinished" && finished.payload.outcome === "aborted") {
    return { playbookId, recorded: false, reason: "运行被中止（用户停止、预算或中断），不记在流程头上" };
  }

  if (!finished || inconclusive(events)) return { playbookId, recorded:false, reason:"发生人工干预、运行中断或环境故障，跳过记分" };
  const deviation = events.find(e => e.type === "Escalated" && e.payload.replay &&
    (e.payload.replay.id === playbookId || e.payload.replay.kind === "skill"));
  if (deviation?.type === "Escalated" && deviation.payload.replay?.step === 1 &&
      !events.some(e => e.type === "ActionRequested" && e.payload.replay)) {
    return { playbookId, recorded: false, reason: "未派发流程步骤，未获得当前环境的验证证据" };
  }
  const walk = walkPlaybook(pb, events, resolve);
  if (deviation) walk.failure ??= "流程已偏离，模型接手";
  const outcome = finished?.type === "RunFinished" ? finished.payload.outcome : null;
  // 停在提交点（partial + 生成了草稿）是写入类流程**应有的终点**：流程把人带到了确认点，
  // 后面的提交由用户确认，不由流程负责。流程步骤全走完且没有失败，就算这条流程仍然有效。
  const reachedCommitPoint = outcome === "partial" && events.some((e) => e.type === "PendingActionCreated");
  const walked = !walk.failure && walk.done === pb.steps.length;
  const last = events.filter(e => e.type === "ActionRequested" && e.payload.replay).at(-1);
  if (walked && outcome === "fail" && last && failedAfterReplay(events, last.event_id)) {
    return { playbookId, recorded:false, reason:"失败发生在流程结束后，跳过记分" };
  }
  const verdict: "success" | "failure" = walked && (outcome === "success" || reachedCommitPoint) ? "success" : "failure";
  const reason =
    walk.failure ??
    (walk.done < pb.steps.length
      ? `按流程只走了 ${walk.done}/${pb.steps.length} 步，剩下的交给模型完成`
      : finished?.type !== "RunFinished"
        ? "运行没有结束"
        : outcome === "success"
          ? "走完全部步骤，终点核对通过"
          : reachedCommitPoint
            ? "走完全部步骤并到达提交点（等待用户确认），流程本身是通的"
            : `运行结果为 ${outcome}`);

  store.admit(
    { app: pb.app, playbookOutcomes: [{ playbookId, success: verdict === "success", runId,
      environment: verdict === "success" ? runEnvironment(events, pb.app, runId, now) : undefined,
      appVersion: started?.payload.target_app === pb.app ? started.payload.app_environment?.version : undefined }] },
    { source: "reuse", runId, judged: verdict === "success" ? "run_verified" : "none" },
    now,
  );
  return { playbookId, recorded: verdict, reason };
}

interface Walk {
  /** 按流程顺序实际执行的步骤数。 */
  done: number;
  /** 流程里某一步执行失败或被守卫拦下的说明。 */
  failure: string | null;
}

/** 按顺序核对：每一步的动作是在该步的起点页面上发出的；顺带记下执行失败或被拦下的那一步。 */
function walkPlaybook(pb: Playbook, events: readonly AnyTrajectoryEvent[], resolve: Resolve): Walk {
  let cursor = 0;
  let lastObs: AnyTrajectoryEvent | null = null;
  let failure: string | null = null;
  let pending: number | null = null;
  let executed = false;
  /** 动作事件 → 它是流程里的第几步（从 0 数）。 */
  const ours = new Map<string, number>();
  for (const e of events) {
    if (e.type === "ObservationTaken") {
      lastObs = e;
      if (pending !== null) {
        const target = e.payload.fingerprint && resolve(e.payload.package, e.payload.fingerprint, e.payload.skeleton_sketch, e.payload.activity);
        if (!executed || target !== pb.steps[pending]!.to) failure ??= "步骤执行或终点页面未核实";
        pending = null;
      }
    }
    if (e.type === "ActionRequested" && cursor < pb.steps.length) {
      const step = pb.steps[cursor]!;
      const from = lastObs && lastObs.type === "ObservationTaken" && lastObs.payload.fingerprint ? resolve(lastObs.payload.package, lastObs.payload.fingerprint, lastObs.payload.skeleton_sketch, lastObs.payload.activity) : null;
      if (from === step.from && matchesStep(step.action, e.payload)) {
        pending = cursor;
        executed = false;
        ours.set(e.event_id, cursor);
        cursor++;
      }
    }
    if (failure || !e.causation_id) continue;
    const step = ours.get(e.causation_id);
    if (step === undefined) continue;
    if (e.type === "GuardDecided" && e.payload.verdict !== "allow") failure = `第 ${step + 1} 步被守卫拦下`;
    if (e.type === "ActionExecuted" && step === pending) executed = e.payload.ok;
    if (e.type === "ActionExecuted" && !e.payload.ok) failure = `第 ${step + 1} 步执行失败：${e.payload.error ?? "原因未知"}`;
  }
  if (pending !== null && cursor === pb.steps.length) failure ??= "缺少终点页面证据";
  return { done: cursor, failure };
}
