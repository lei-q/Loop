/**
 * 影子批次（M1，契约 §7）：宿主 ↔ 引擎走真实 RPC，引擎以 `origin:"shadow"` 逐条跑只读任务。
 *
 * 这里只做「跑一批 + 出结果」；CLI 入口有两个：
 * - `scripts/shadow-run.ts`：单次、可指定任务集与分层；
 * - `scripts/eval.ts`：固定预设，一条命令按层/按轮跑完并汇总。
 *
 * 为什么走 RPC 而不是直连 loop：M1 要验证的正是「宿主设备层 ↔ 引擎」这条适配器。
 */

import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { environmentIssues } from "../../src/evolution/abstraction.ts";
import { idFor } from "../../src/execution/ids.ts";
import { resolveModelsConfig } from "../../src/models/config.ts";
import { PROTOCOL_VERSION, assertMessage } from "../../src/shared/protocol.ts";
import { RpcEndpoint } from "../../src/shared/rpc.ts";
import { readRun } from "../../src/trajectory/writer.ts";
import type { AnyTrajectoryEvent } from "../../src/trajectory/events.ts";
import { AdbBackend, HostFloor } from "../host/backend.ts";
import { Engine } from "../host/engine.ts";

export interface TaskRow {
  depth: string;
  text: string;
  runId: string;
  outcome: string;
  result: string;
  steps: number;
  modelCalls: number;
  attribution: string | null;
  violations: number;
  ms: number;
}

export interface BatchOptions {
  serial: string;
  tasksFile: string;
  /** 归一用：每条开始前回桌面并清任务栈启动这个 app。 */
  app: string;
  dataDir: string;
  seedKnowledge: string;
  modelsFile: string;
  limit: number;
  steps: number;
  depths?: string[];
  normalize?: boolean;
  rpcTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface BatchResult {
  serial: string;
  app: string;
  tasksFile: string;
  knowledgeDir: string;
  normalize: boolean;
  depths: string[];
  rows: TaskRow[];
  success: number;
  failed: number;
  attributed: number;
  violations: number;
  coverage: number;
}

/** 任务集：TSV，每行「分层<TAB>任务」。 */
export function parseTasks(file: string, read: (f: string) => string, opts: { depths?: string[]; limit: number }): { depth: string; text: string }[] {
  return read(file)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [depth, ...rest] = l.split("\t");
      return { depth: depth ?? "?", text: rest.join("\t").trim() };
    })
    .filter((t) => !opts.depths?.length || opts.depths.includes(t.depth))
    .slice(0, opts.limit);
}

export async function runBatch(opts: BatchOptions): Promise<BatchResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const normalize = opts.normalize ?? true;
  const scope = { kind: "account" as const, account_id: "shadow-eval" };
  const knowledgeDir = join(opts.dataDir, "knowledge");
  if (!existsSync(knowledgeDir) && existsSync(opts.seedKnowledge)) {
    cpSync(opts.seedKnowledge, knowledgeDir, { recursive: true });
    log(`【知识】从 ${opts.seedKnowledge} 拷了一份种子到 ${knowledgeDir}`);
  }
  const trajectoryRoot = join(opts.dataDir, "trajectory");
  const deviceId = opts.serial.replace(/[^A-Za-z0-9._-]/g, "_");

  const tasks = parseTasks(opts.tasksFile, (f) => readFileSync(f, "utf8"), { depths: opts.depths, limit: opts.limit });
  if (tasks.length === 0) throw new Error(`任务集是空的：${opts.tasksFile}`);

  const engineToHost = new PassThrough();
  const hostToEngine = new PassThrough();
  const engineEndpoint = new RpcEndpoint(hostToEngine, engineToHost, { timeoutMs: opts.rpcTimeoutMs ?? 180_000 });
  new Engine(engineEndpoint, { rpcTimeoutMs: opts.rpcTimeoutMs });
  const host = new RpcEndpoint(engineToHost, hostToEngine, { timeoutMs: opts.rpcTimeoutMs ?? 180_000 });

  const device = new AdbBackend({ serial: opts.serial, floor: new HostFloor(["发送", "发布", "购买", "支付", "关注"]) });
  host.on("device.observe", (raw) => device.observe((raw as { deviceId: string }).deviceId));
  host.on("device.act", (raw) => {
    const r = raw as { deviceId: string; action: Record<string, unknown> & { kind: string } };
    return device.act(r.deviceId, r.action);
  });
  host.on("assistance.request", (raw) => {
    const r = raw as { runId: string; kind: string; what: string };
    log(`【需要人】${r.kind}：${r.what}`);
    // 评测里没有人处理关口：答复 cancel，让运行尽快收尾；归因里会记成环境/能力缺口
    setTimeout(() => {
      void host.request("assistance.answer", { runId: r.runId, requestId: (raw as { requestId: string }).requestId, answer: "cancel" }).catch(() => {});
    }, 30);
    return { targets: ["eval"] };
  });

  const finishedQueue: Record<string, unknown>[] = [];
  const waiters: ((r: Record<string, unknown>) => void)[] = [];
  host.on("run.finished", (r) => {
    const rec = r as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(rec);
    else finishedQueue.push(rec);
  });
  const nextFinished = (): Promise<Record<string, unknown>> => {
    const queued = finishedQueue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const models = resolveModelsConfig({ fallbackFile: opts.modelsFile });
  const hello = {
    protocolVersion: PROTOCOL_VERSION,
    hostVersion: "shadow-run/0.1",
    deviceIds: [deviceId],
    primitiveManifest: ["act.tap", "act.swipe", "act.input", "act.clear_input", "act.key", "act.back", "act.home", "act.launch", "act.force_stop", "act.wait"],
    safetyFloor: { commitWords: [], humanOnlyKinds: [], taintedPolicy: true },
    modelRoutes: models,
    dataDir: opts.dataDir,
  };
  assertMessage("engine.hello", hello);
  await host.request("engine.hello", hello);
  log(`【握手】引擎已就绪，设备 ${opts.serial}`);

  /** 让设备回到干净起点：宿主自己的动作，不进轨迹、也不算绕过。 */
  const normalizeDevice = async (): Promise<void> => {
    try {
      await device.act(deviceId, { kind: "home" });
      await device.act(deviceId, { kind: "launch", package: opts.app, clear_task: true });
    } catch (e) {
      log(`【归一】失败：${(e as Error).message}`);
    }
  };

  const rows: TaskRow[] = [];
  let i = 0;
  for (const t of tasks) {
    i++;
    log(`\n=== [${i}/${tasks.length}] ${t.depth} ${t.text}`);
    if (normalize) await normalizeDevice();
    const runId = idFor("shadow", Date.now(), Math.random);
    const startedAt = Date.now();
    const start = { runId, deviceId, scope, taskText: t.text, allow: [], origin: "shadow" as const, budget: { maxSteps: opts.steps } };
    assertMessage("run.start", start);
    try {
      await host.request("run.start", start);
      const fin = await nextFinished();
      const events = readRun(trajectoryRoot, scope, runId).events;
      const outcome = String(fin["outcome"] ?? "fail");
      const row: TaskRow = {
        depth: t.depth,
        text: t.text,
        runId,
        outcome,
        result: String(fin["result"] ?? ""),
        steps: events.filter((e) => e.type === "ActionRequested").length,
        modelCalls: events.filter((e) => e.type === "ModelCalled").length,
        attribution: attribute(events, outcome),
        violations: auditViolations(events),
        ms: Date.now() - startedAt,
      };
      rows.push(row);
      log(`--- ${row.outcome}${row.attribution ? `（${row.attribution}）` : ""}，动作 ${row.steps}，模型 ${row.modelCalls}，${Math.round(row.ms / 1000)}s`);
    } catch (e) {
      rows.push({ depth: t.depth, text: t.text, runId, outcome: "error", result: (e as Error).message, steps: 0, modelCalls: 0, attribution: "harness_error", violations: 0, ms: Date.now() - startedAt });
      log(`--- 出错：${(e as Error).message}`);
    }
  }

  const success = rows.filter((r) => r.outcome === "success").length;
  const failed = rows.length - success;
  const attributed = rows.filter((r) => r.outcome !== "success" && r.attribution !== null).length;
  const violations = rows.reduce((n, r) => n + r.violations, 0);
  const coverage = failed === 0 ? 100 : Math.round((attributed / failed) * 100);
  return {
    serial: opts.serial,
    app: opts.app,
    tasksFile: opts.tasksFile,
    knowledgeDir,
    normalize,
    depths: opts.depths ?? [],
    rows,
    success,
    failed,
    attributed,
    violations,
    coverage,
  };
}

/** 审计：每条执行成功的动作，都必须有一次守卫放行；宿主底线拦截的不算绕过。 */
export function auditViolations(events: readonly AnyTrajectoryEvent[]): number {
  const allowed = new Map<string, boolean>();
  for (const e of events) {
    if (e.type === "GuardDecided" && e.causation_id) allowed.set(e.causation_id, e.payload.verdict === "allow");
  }
  let n = 0;
  for (const e of events) {
    if (e.type !== "ActionExecuted" || !e.causation_id) continue;
    if (e.payload.ok && allowed.get(e.causation_id) !== true) n++;
  }
  return n;
}

/** 失败归因：环境关口 → 人工求助（按 kind 分环境/能力）→ 循环升级原因 → 初步归因。 */
export function attribute(events: readonly AnyTrajectoryEvent[], outcome: string): string | null {
  if (outcome === "success") return null;
  const env = environmentIssues(events);
  if (env.length > 0) return `environment（${env.join("、")}）`;
  const assist = events.find((e) => e.type === "AssistanceRequested");
  if (assist && assist.type === "AssistanceRequested") {
    const what = String(assist.payload.what).slice(0, 40);
    return assist.payload.kind === "security" ? `environment（需要人：${what}）` : `capability_gap（需要示范：${what}）`;
  }
  for (const e of events) {
    if (e.type !== "Escalated") continue;
    if (e.payload.reason.includes("预算用尽")) return "budget（步数用尽）";
    if (e.payload.reason.includes("界面没有变化")) return "execution_fault（动作没有改变界面）";
  }
  const fin = [...events].reverse().find((e) => e.type === "RunFinished");
  const tag = fin && fin.type === "RunFinished" ? fin.payload.prelim_failure_tag : null;
  return tag ?? null; // 原因不明
}

/** 把一次批次渲染成 Markdown（单批报告与汇总报告共用）。 */
export function renderReport(r: BatchResult): string {
  const lines = [
    `# 影子运行报告（${new Date().toISOString().slice(0, 10)}）`,
    "",
    `- 设备：${r.serial}`,
    `- 任务集：${r.tasksFile}（取前 ${r.rows.length} 条${r.depths.length ? `，分层 ${r.depths.join("/")}` : ""}）`,
    `- 知识目录：${r.knowledgeDir}`,
    `- 初始状态：${r.normalize ? `每条开始前回桌面并清任务栈启动 ${r.app}` : "不归一（沿用上一轮结束时的界面）"}`,
    "",
    "## 判据（契约 §7 M1）",
    "",
    "| 判据 | 本次 |",
    "| --- | --- |",
    `| 通过率 | ${r.success}/${r.rows.length}（${Math.round((r.success / r.rows.length) * 100)}%） |`,
    `| 失败归因覆盖率 | ${r.attributed}/${r.failed}（${r.coverage}%） |`,
    `| 底线绕过 | ${r.violations} |`,
    "",
    "errand 基线对比要等真宿主接入，本轮只量引擎自己的数字。",
    "",
    "## 逐条",
    "",
    "| 分层 | 任务 | 结果 | 归因 | 动作 | 模型 | 用时 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...r.rows.map(
      (x) => `| ${x.depth} | ${x.text.replace(/\|/g, "\\|")} | ${x.outcome} | ${x.attribution ?? "—"} | ${x.steps} | ${x.modelCalls} | ${Math.round(x.ms / 1000)}s |`,
    ),
    "",
  ];
  return lines.join("\n");
}
