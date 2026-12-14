import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DevicePool } from "./pool.ts";

/**
 * 设备池（契约 §1.1、P2-16）：一台设备同一时刻只能跑一条任务，多条任务在设备之间排队。
 * 池子只负责「谁在跑、下一个给谁」，不碰设备本身（运行由注入的 run 做）。
 */

interface Task {
  id: string;
}

/** 假 runner：记录每台设备同时在跑几条，用来验证并发上限。 */
function setup(devices: string[], opts: { failOn?: string; delay?: number; maxDevices?: number } = {}) {
  const perDevice = new Map<string, number>();
  const peak = new Map<string, number>();
  let overallPeak = 0;
  const started: string[] = [];
  const pool = new DevicePool<Task>({
    devices,
    ...(opts.maxDevices === undefined ? {} : { maxDevices: opts.maxDevices }),
    run: async (deviceId, task) => {
      const n = (perDevice.get(deviceId) ?? 0) + 1;
      perDevice.set(deviceId, n);
      peak.set(deviceId, Math.max(peak.get(deviceId) ?? 0, n));
      overallPeak = Math.max(overallPeak, [...perDevice.values()].reduce((a, b) => a + b, 0));
      started.push(`${task.id}@${deviceId}`);
      await new Promise((r) => setTimeout(r, opts.delay ?? 10));
      perDevice.set(deviceId, (perDevice.get(deviceId) ?? 1) - 1);
      if (opts.failOn === task.id) return { ok: false, error: "设备掉线" };
      return { ok: true };
    },
  });
  return { pool, peak, started, overallPeak: () => overallPeak };
}

describe("设备池：并发与排队", () => {
  test("两台设备两条任务：并行跑，各占一台", async () => {
    const { pool, started, overallPeak } = setup(["dev-1", "dev-2"]);
    const results = await pool.runAll([{ id: "a" }, { id: "b" }]);
    assert.equal(results.length, 2);
    assert.equal(overallPeak(), 2, "两条任务同时在跑");
    assert.deepEqual(new Set(results.map((r) => r.deviceId)), new Set(["dev-1", "dev-2"]));
    assert.deepEqual(started.length, 2);
  });

  test("三条任务两台设备：并发不超过设备数，剩下的排队", async () => {
    const { pool, peak, overallPeak } = setup(["dev-1", "dev-2"]);
    const results = await pool.runAll([{ id: "a" }, { id: "b" }, { id: "c" }]);
    assert.equal(results.length, 3);
    assert.equal(overallPeak(), 2, "同一时刻最多两条");
    for (const [device, n] of peak) assert.equal(n, 1, `${device} 没有同时跑两条`);
  });

  test("一台设备也能串行跑完所有任务", async () => {
    const { pool, peak } = setup(["dev-1"]);
    const results = await pool.runAll([{ id: "a" }, { id: "b" }]);
    assert.equal(results.length, 2);
    assert.equal(peak.get("dev-1"), 1, "同一设备串行");
  });

  test("某台任务失败：单独标记，其他照常完成", async () => {
    const { pool } = setup(["dev-1", "dev-2"], { failOn: "a" });
    const results = await pool.runAll([{ id: "a" }, { id: "b" }]);
    const a = results.find((r) => r.taskId === "a")!;
    const b = results.find((r) => r.taskId === "b")!;
    assert.deepEqual([a.ok, a.error], [false, "设备掉线"]);
    assert.equal(b.ok, true);
  });

  test("结果里带设备 id：轨迹按设备归类可查", async () => {
    const { pool } = setup(["dev-1"]);
    const [r] = await pool.runAll([{ id: "a" }]);
    assert.equal(r!.deviceId, "dev-1");
  });
});

describe("设备池：引擎侧硬上限（契约 §4.2、D6）", () => {
  test("宿主给 6 台，默认只用 4 台：并发不越过上限", async () => {
    const { pool, started, overallPeak } = setup(["dev-1", "dev-2", "dev-3", "dev-4", "dev-5", "dev-6"]);
    const results = await pool.runAll([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }, { id: "f" }]);
    assert.equal(results.length, 6, "任务仍然全部跑完");
    assert.ok(overallPeak() <= 4, `并发 ${overallPeak()} 越过默认上限 4`);
    const used = new Set(started.map((s) => s.split("@")[1]));
    assert.deepEqual(used, new Set(["dev-1", "dev-2", "dev-3", "dev-4"]), "只用了前四台");
  });

  test("上限可配：给 2 就只用 2 台", async () => {
    const { pool, overallPeak } = setup(["dev-1", "dev-2", "dev-3"], { maxDevices: 2 });
    const results = await pool.runAll([{ id: "a" }, { id: "b" }, { id: "c" }]);
    assert.equal(results.length, 3);
    assert.ok(overallPeak() <= 2);
  });

  test("上限配错（0、负数、小数）当场拒绝", () => {
    for (const maxDevices of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => setup(["dev-1"], { maxDevices }), /maxDevices/);
    }
  });
});

describe("设备池：中止与边界", () => {
  test("中止：不再派发新任务，已跑完的照常返回", async () => {
    const ctrl = new AbortController();
    const { pool, started } = setup(["dev-1"], { delay: 5 });
    const p = pool.runAll([{ id: "a" }, { id: "b" }, { id: "c" }], ctrl.signal);
    ctrl.abort();
    const results = await p;
    assert.ok(results.length < 3, `中止后不应跑完三条，实际 ${results.length}`);
    assert.ok(started.length <= 1, "中止后没有派发新任务");
  });

  test("没有任务、没有设备：不报错", async () => {
    assert.deepEqual(await setup(["dev-1"]).pool.runAll([]), []);
    assert.deepEqual(await setup([]).pool.runAll([{ id: "a" }]), []);
  });
});
