import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SchedulingError, SlotManager, type SlotPort, type Window } from "./slot-port.ts";

/**
 * 调度端口（契约 §4.2）：宿主持有执行槽，引擎只提交、让出、等空闲窗口。
 * 这里用假适配器验收引擎侧规则：一运行一槽、幂等释放、抢占先标记收尾、端口故障与拒绝分开。
 */

class FakeSlots implements SlotPort {
  readonly calls: string[] = [];
  answer: "granted" | "queued" | "denied" = "granted";
  offline = false;
  windows: Window[] = [];
  private cb: ((runId: string) => void) | null = null;

  async acquire(deviceId: string, runId: string, priority: string): Promise<"granted" | "queued" | "denied"> {
    if (this.offline) throw new Error("宿主没有响应");
    this.calls.push(`acquire ${deviceId} ${runId} ${priority}`);
    return this.answer;
  }
  async release(deviceId: string, runId: string): Promise<void> {
    if (this.offline) throw new Error("宿主没有响应");
    this.calls.push(`release ${deviceId} ${runId}`);
  }
  onPreempt(cb: (runId: string) => void): void {
    this.cb = cb;
  }
  /** 测试里模拟宿主发起抢占。 */
  fire(runId: string): void {
    this.cb?.(runId);
  }
  async idleWindows(): Promise<Window[]> {
    if (this.offline) throw new Error("宿主没有响应");
    return this.windows;
  }
}

function setup() {
  const port = new FakeSlots();
  const audit: string[] = [];
  const mgr = new SlotManager(port, (l) => audit.push(l), () => 1_000);
  return { port, audit, mgr };
}

describe("调度端口：取槽与释放", () => {
  test("取到槽：状态 granted；释放一次就够，重复释放不再打扰宿主", async () => {
    const { port, mgr } = setup();
    assert.equal(await mgr.acquire("dev-1", "run-a", "user_adhoc"), "granted");
    assert.equal(mgr.state("run-a"), "granted");
    await mgr.release("run-a");
    await mgr.release("run-a");
    assert.deepEqual(port.calls, ["acquire dev-1 run-a user_adhoc", "release dev-1 run-a"]);
    assert.equal(mgr.state("run-a"), "released");
  });

  test("被拒绝：状态 denied，释放时不调宿主", async () => {
    const { port, mgr } = setup();
    port.answer = "denied";
    assert.equal(await mgr.acquire("dev-1", "run-b", "daily_plan"), "denied");
    await mgr.release("run-b");
    assert.deepEqual(port.calls, ["acquire dev-1 run-b daily_plan"]);
  });

  test("排队中：状态 queued，释放时不调宿主（槽本来就不在手上）", async () => {
    const { port, mgr } = setup();
    port.answer = "queued";
    await mgr.acquire("dev-1", "run-c", "revalidation");
    await mgr.release("run-c");
    assert.deepEqual(port.calls, ["acquire dev-1 run-c revalidation"]);
    assert.equal(mgr.state("run-c"), "released");
  });

  test("同一次运行重复取槽：拒绝，不打扰宿主", async () => {
    const { port, mgr } = setup();
    await mgr.acquire("dev-1", "run-a", "user_adhoc");
    await assert.rejects(() => mgr.acquire("dev-1", "run-a", "user_adhoc"), (e: unknown) => e instanceof SchedulingError && e.code === "already_held");
    assert.equal(port.calls.length, 1);
  });

  test("端口故障：取槽与释放都明确失败，不当成被拒绝", async () => {
    const { port, mgr } = setup();
    port.offline = true;
    await assert.rejects(() => mgr.acquire("dev-1", "run-d", "user_adhoc"), (e: unknown) => e instanceof SchedulingError && e.code === "port_unavailable");
    port.offline = false;
    await mgr.acquire("dev-1", "run-d", "user_adhoc");
    port.offline = true;
    await assert.rejects(() => mgr.release("run-d"), (e: unknown) => e instanceof SchedulingError && e.code === "port_unavailable");
  });
});

describe("调度端口：抢占", () => {
  test("宿主发起抢占：标记为收尾中并留痕，随后释放；重复抢占只认第一次", async () => {
    const { port, audit, mgr } = setup();
    await mgr.acquire("dev-1", "run-a", "user_adhoc");
    port.fire("run-a");
    assert.equal(mgr.state("run-a"), "preempting");
    assert.equal(audit.length, 1);
    assert.match(audit[0]!, /run-a/);
    assert.equal(mgr.preempt("run-a"), false, "已经在收尾，不重复触发");
    await mgr.release("run-a");
    assert.equal(mgr.state("run-a"), "released");
  });

  test("没有槽的运行被抢占：忽略", () => {
    const { port, mgr } = setup();
    port.fire("run-unknown");
    assert.equal(mgr.state("run-unknown"), null);
  });

  test("排队中的运行被抢占：不改状态（还没拿到槽）", async () => {
    const { port, mgr } = setup();
    port.answer = "queued";
    await mgr.acquire("dev-1", "run-q", "daily_plan");
    port.fire("run-q");
    assert.equal(mgr.state("run-q"), "queued");
  });
});

describe("调度端口：空闲窗口", () => {
  test("透传宿主的空闲窗口", async () => {
    const { port, mgr } = setup();
    port.windows = [{ start: 100, end: 200 }];
    assert.deepEqual(await mgr.idleWindows("dev-1"), [{ start: 100, end: 200 }]);
  });

  test("端口故障：明确失败", async () => {
    const { port, mgr } = setup();
    port.offline = true;
    await assert.rejects(() => mgr.idleWindows("dev-1"), (e: unknown) => e instanceof SchedulingError && e.code === "port_unavailable");
  });
});
