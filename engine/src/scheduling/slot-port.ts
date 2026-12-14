import type { AuditSink } from "../identity/account-port.ts";

/**
 * 调度端口（引擎接口契约 §4.2）。
 *
 * 执行槽由宿主持有：一设备一槽、接管暂停、用户手动用手机暂停日常计划，这些产品行为在宿主。
 * 引擎这边只做三件事——提交、让出、等空闲窗口；进化从不直接操作设备，空闲复验也走同一个运行入口。
 */

export type Priority = "compensation" | "user_adhoc" | "daily_plan" | "revalidation";

export interface Window {
  start: number;
  end: number;
}

export interface SlotPort {
  acquire(deviceId: string, runId: string, priority: Priority): Promise<"granted" | "queued" | "denied">;
  release(deviceId: string, runId: string): Promise<void>;
  /** 宿主发起抢占时通知引擎；引擎收到后先收尾再让槽（依赖断点续跑）。 */
  onPreempt(cb: (runId: string) => void): void;
  idleWindows(deviceId: string): Promise<Window[]>;
}

export type SchedulingErrorCode = "already_held" | "port_unavailable";

export class SchedulingError extends Error {
  readonly code: SchedulingErrorCode;
  constructor(code: SchedulingErrorCode, message: string) {
    super(message);
    this.name = "SchedulingError";
    this.code = code;
  }
}

/** 一次运行在调度上的状态。 */
export type SlotState = "granted" | "queued" | "denied" | "preempting" | "released";

/**
 * 引擎侧的槽管理：记住每个运行动到哪一步，做幂等释放与抢占标记。
 * 不排队、不做优先级排序——那是宿主的事，引擎拿到 queued 就等着。
 */
export class SlotManager {
  private readonly port: SlotPort;
  private readonly audit: AuditSink;
  private readonly now: () => number;
  private readonly slots = new Map<string, { deviceId: string; state: SlotState }>();

  constructor(port: SlotPort, audit: AuditSink, now: () => number) {
    this.port = port;
    this.audit = audit;
    this.now = now;
    port.onPreempt((runId) => {
      this.preempt(runId);
    });
  }

  async acquire(deviceId: string, runId: string, priority: Priority): Promise<"granted" | "queued" | "denied"> {
    const cur = this.slots.get(runId);
    if (cur && cur.state !== "released" && cur.state !== "denied") {
      throw new SchedulingError("already_held", `运行 ${runId} 已经占着槽（${cur.state}），不能重复取`);
    }
    let answer: "granted" | "queued" | "denied";
    try {
      answer = await this.port.acquire(deviceId, runId, priority);
    } catch (e) {
      throw new SchedulingError("port_unavailable", `调度端口不可用：${(e as Error).message}`);
    }
    this.slots.set(runId, { deviceId, state: answer });
    return answer;
  }

  state(runId: string): SlotState | null {
    return this.slots.get(runId)?.state ?? null;
  }

  /**
   * 被抢占：标记为收尾中，由调用方执行补偿并结束运行，然后调 release。
   * 只对拿到槽的运行生效；重复通知只认第一次。补偿不重新取槽——运行还没结束，槽还在手上。
   */
  preempt(runId: string): boolean {
    const slot = this.slots.get(runId);
    if (!slot || slot.state !== "granted") return false;
    slot.state = "preempting";
    this.audit(`${new Date(this.now()).toISOString()} 运行 ${runId} 被抢占：先收尾再让槽`);
    return true;
  }

  /** 幂等释放：没拿到槽（排队、被拒）不打扰宿主；已经释放过不再调。 */
  async release(runId: string): Promise<void> {
    const slot = this.slots.get(runId);
    if (!slot || slot.state === "released") return;
    if (slot.state === "queued" || slot.state === "denied") {
      slot.state = "released";
      return;
    }
    try {
      await this.port.release(slot.deviceId, runId);
    } catch (e) {
      throw new SchedulingError("port_unavailable", `让槽失败：${(e as Error).message}`);
    }
    slot.state = "released";
  }

  /** 空闲窗口：进化拿它决定什么时候跑复验，复验本身仍走同一个运行入口。 */
  async idleWindows(deviceId: string): Promise<Window[]> {
    try {
      return await this.port.idleWindows(deviceId);
    } catch (e) {
      throw new SchedulingError("port_unavailable", `查空闲窗口失败：${(e as Error).message}`);
    }
  }
}
