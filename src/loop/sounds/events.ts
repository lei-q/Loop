import type { ComputerTask, DeviceEvent, PhoneTask } from "../api";
import { choose, scenes, type Preferences, type Scene, type Signal } from "./catalog.ts";

// Different host channels can report the same run or transfer. Keep a bounded,
// window-local history, never message bodies, file names or notification text.
export function createAlerts(settings: () => Preferences, output: (signal: Signal) => void) {
  const seen = new Set<string>();
  const disconnected = new Set<string>();
  const tasks = new Map<string, string>();
  const finished = new Map<string, number>();
  const batches = new Map<string, {id:string; remaining:Set<string>; failed:boolean}>();
  let queue: Signal[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0, priority = 0;

  function remember(key: string) {
    seen.add(key);
    if (seen.size > 2048) seen.delete(seen.values().next().value!);
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const winner = choose(queue, settings());
    queue = [];
    if (!winner) return;
    const now = Date.now();
    if (now - last < 850 && priority >= scenes[winner.scene][4]) return;
    last = now;
    priority = scenes[winner.scene][4];
    output(winner);
  }

  function accept(signal: Signal) {
    const { scene, id, thread } = signal;
    const prefs = settings();
    if (scene === "send") {
      if (thread) finished.delete(thread);
      if (prefs.enabled && prefs.volume && prefs.sounds.send.enabled && !queue.length && Date.now() - last > 450) output(signal);
      return;
    }
    const key = scene + ":" + id;
    if (seen.has(key)) return;
    remember(key);
    if (!prefs.enabled || !prefs.volume) return;
    if (!prefs.sounds[scene].enabled && !(scene === "done" && prefs.sounds.batch.enabled)) return;
    if (thread && (scene === "done" || scene === "failure") && prefs.sounds[scene].enabled) {
      finished.set(thread, Date.now());
      if (finished.size > 128) finished.delete(finished.keys().next().value!);
    }
    if (thread && scene === "reply" && Date.now() - (finished.get(thread) ?? 0) < 3000) return;
    const urgent = scenes[scene][4] >= 4;
    const expedite = urgent && !queue.some(s => scenes[s.scene][4] >= 4);
    queue.push(signal);
    // Host drains scheduler events every 700 ms. Allow the matching reply to
    // join a completion without delaying requests for human intervention.
    if (expedite) clearTimeout(timer);
    if (!timer || expedite) timer = setTimeout(flush, urgent ? 120 : scene === "done" || scene === "reply" ? 760 : 180);
  }

  function device(e: DeviceEvent) {
    const id = e.objectId;
    const phone = e.phoneId;
    let scene: Scene | undefined;
    switch (e.kind) {
      case "device.connected": case "device.moved":
        scene = phone && disconnected.delete(phone) ? "recover" : "connect"; break;
      case "device.disconnected": case "device.mismatch":
        if (phone) disconnected.add(phone);
        scene = e.kind === "device.mismatch" ? "mismatch" : "offline"; break;
      case "human.login": case "human.verify": case "human.face": case "human.pay": scene = "takeover"; break;
      case "business.lead": scene = "lead"; break;
      case "material.received": scene = "material"; break;
      case "transfer.sent": scene = "transfer"; break;
      case "task.done": scene = "done"; break;
      case "task.failed": scene = "failure"; break;
    }
    if (scene) accept({scene, id});
  }

  // Multi-account publishing returns separate receipts. Keep that group across
  // navigation, even if its phones finish minutes apart.
  function trackBatch(ids: string[]) {
    const group = {id:ids[0], remaining:new Set(ids), failed:false};
    for (const id of ids) {
      const status = tasks.get(id)?.split(":")[0];
      if (status === "done" || status === "failed" || status === "stopped") {
        group.remaining.delete(id);
        if (status !== "done") group.failed = true;
      } else batches.set(id, group);
    }
    if (group.remaining.size) queue = queue.filter(s=>s.scene !== "done" || !ids.includes(s.id));
    while (batches.size > 2048) batches.delete(batches.keys().next().value!);
  }

  function task(t: PhoneTask | ComputerTask) {
    const id = "runId" in t && t.runId || t.id;
    const thread = t.threadId;
    const q = "question" in t ? t.question : null;
    const status = [t.status, q?.kind, q?.askId, t.steps?.length].join(":");
    if (tasks.get(t.id) === status) return;
    tasks.set(t.id, status);
    if (tasks.size > 512) tasks.delete(tasks.keys().next().value!);
    const group = batches.get(t.id);
    if (group && (t.status === "done" || t.status === "failed" || t.status === "stopped")) {
      batches.delete(t.id);
      group.remaining.delete(t.id);
      if (t.status !== "done") group.failed = true;
      if (t.status === "done") {
        remember("done:" + id);
        if (!group.failed && !group.remaining.size) accept({scene:"batch", id:group.id, thread});
        return;
      }
    }
    switch (t.status) {
      case "running": accept({scene:"start", id, thread}); break;
      case "done": case "failed": accept({scene:t.status === "done" ? "done" : "failure", id, thread}); break;
      case "need_you": accept({scene:"takeover", id:q?.askId || id + ":" + status, thread}); break;
      case "asking":
        if (q) accept({scene:q.kind === "commit" || q.kind === "confirm" ? "approval" : "question", id:q.askId || id + ":" + status, thread});
        break;
      // A waiting desktop task sends the actual question/approval separately.
    }
  }

  return {accept, device, task, trackBatch, disconnected, flush, dispose() { clearTimeout(timer); queue = []; }};
}
