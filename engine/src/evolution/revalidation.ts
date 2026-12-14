import type { Window } from "../scheduling/slot-port.ts";

/**
 * 空闲复验（方案 §18.5、P2-14）：用户空闲时把候选知识重新跑一遍只读路径，结果走同一套回写。
 *
 * 引擎只管四件事：什么时候能跑（空闲窗口）、跑几个（预算）、按顺序跑、被打断就停。
 * 真正跑任务的是注入的 runner——必须是只读路径、停在提交点之前；进化从不直接操作设备。
 */

export interface IdleWindow extends Window {}

export interface RevalidationJob {
  playbookId: string;
  /** 复验要用的任务描述（来自候选知识的模板，参数已填好）。 */
  taskText: string;
  /** 复验要用的 app（来自流程本身）；给了就由 runner 负责回到这个 app。 */
  app?: string;
}

export interface RevalidationResult {
  attempted: string[];
  succeeded: string[];
  failed: string[];
  stoppedBy: "done" | "no_window" | "aborted" | "budget";
}

export interface IdleRevalidationDeps {
  /** 宿主的空闲窗口（来自调度端口的 idleWindows）。 */
  windows(deviceId: string): Promise<readonly IdleWindow[]>;
  now(): number;
  /** 跑一次只读复验；返回结果。断开、超时都算 fail，由调用方决定怎么记。 */
  runner(job: RevalidationJob, signal: AbortSignal): Promise<"success" | "fail">;
  /** 结果回写：成功记成功、失败记失败，与复用回写是同一条路径。 */
  record(playbookId: string, ok: boolean): void;
  /** 一个窗口最多跑几个，默认 3：复验是顺带做的，不能占满用户的设备。 */
  maxPerWindow?: number;
}

export class IdleRevalidation {
  private readonly deps: IdleRevalidationDeps;

  constructor(deps: IdleRevalidationDeps) {
    this.deps = deps;
  }

  async run(deviceId: string, jobs: readonly RevalidationJob[], signal: AbortSignal): Promise<RevalidationResult> {
    const windows = await this.deps.windows(deviceId);
    const now = this.deps.now();
    const open = windows.some((w) => now >= w.start && now <= w.end);
    if (!open) return { attempted: [], succeeded: [], failed: [], stoppedBy: "no_window" };

    const max = this.deps.maxPerWindow ?? 3;
    const attempted: string[] = [];
    const succeeded: string[] = [];
    const failed: string[] = [];
    for (const job of jobs) {
      if (signal.aborted) return { attempted, succeeded, failed, stoppedBy: "aborted" };
      if (attempted.length >= max) return { attempted, succeeded, failed, stoppedBy: "budget" };
      const result = await this.deps.runner(job, signal);
      attempted.push(job.playbookId);
      if (result === "success") {
        succeeded.push(job.playbookId);
        this.deps.record(job.playbookId, true);
      } else {
        failed.push(job.playbookId);
        this.deps.record(job.playbookId, false);
      }
    }
    return { attempted, succeeded, failed, stoppedBy: "done" };
  }
}
