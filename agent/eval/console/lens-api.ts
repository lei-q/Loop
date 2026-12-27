import { commands, historySteps, phoneCount,phoneNames } from "./phone-commands";
import { z } from "zod";
import { cloudReport } from "./cloud";
import { knowledgeRef } from "./phone-knowledge";
import {
  annotate,
  configureLens,
  lensFiles,
  lensSettings,
  readLens,
  requireSnapshot,
  type LensRun,
  type DeviceRegression,
} from "../../../shared/lens";
import { inspectRun, overview } from "./lens-analysis";
import { changeSchema, compare, editable, examples, fingerprint, judge, preview, replayTargets, sender } from "./lens-lab";

const modelTarget = z.object({
  cap: z.enum(["chat", "reply"]),
  model: z.string(),
  provider: z.string(),
  revision: z.string(),
});
const modelPair = z.object({
  ids: z.array(z.string()).min(1).max(10),
  index: z.number().int().nonnegative(),
  repeats: z.number().int().min(1).max(5),
  baseline: modelTarget,
  candidate: modelTarget,
});
const request = z.discriminatedUnion("op", [
  modelPair.extend({ op: z.literal("freeze") }).strict(),
  modelPair.extend({ op: z.literal("models"), dataset: z.string() }).strict(),
  z.object({ op: z.literal("regression"), id: z.string(), trial: z.string() }).strict(),
  z.object({ op: z.literal("list") }),
  z.object({ op: z.literal("phone"), id: z.string() }),
  z.object({ op: z.literal("steps"), id: z.string().optional() }),
  z.object({ op: z.literal("configure"), mode: z.enum(["off", "stats", "deep"]) }),
  z.object({ op: z.literal("clear") }),
  z.object({ op: z.literal("show"), id: z.string() }),
  z.object({ op: z.literal("preview"), id: z.string(), index: z.number().int().nonnegative(), change: changeSchema }),
  z.object({
    op: z.literal("review"),
    id: z.string(),
    trial: z.string(),
    status: z.enum(["通过", "退步", "待复核"]),
    note: z.string().trim().min(1).max(500),
  }),
  z.object({
    op: z.literal("judge"),
    chain: z.array(z.string()).optional(),
    id: z.string(),
    cap: z.enum(["chat", "reply"]),
    model: z.string(),
    provider: z.string(),
  }),
  z.object({
    op: z.literal("compare"),
    ids: z.array(z.string()).min(1).max(10),
    index: z.number().int().nonnegative(),
    change: changeSchema,
    repeats: z.number().int().min(1).max(5),
    cap: z.enum(["chat", "reply"]),
    model: z.string(),
    provider: z.string(),
  }),
]);
let fixtures: Promise<LensRun[]> | undefined;
export function localRuns() {
  const runs = readLens();
  const parents = new Map<string, LensRun>();
  for (const run of runs) {
    if (run.method !== "chat") continue;
    for (const item of run.calls.flatMap((call) => call.decisions)) {
      if (item.errand) parents.set(item.errand, run);
    }
  }
  for (const run of runs) {
    if (run.method === "chat" || run.mode !== "deep") continue;
    const parent = parents.get(run.links[0]);
    if (parent) {
      run.question = parent.question;
      run.previous = parent.previous;
      run.thread = parent.thread;
    }
  }
  return runs;
}
// Follow explicit task IDs across wake-ups. Unrelated turns in the same topic
// must not become part of the external reviewer input.
function chainFor(run: LensRun, runs: LensRun[]) {
  const linked = new Set([run]);
  const ids = new Set(run.links);
  for (const item of linked) {
    for (const id of item.links) ids.add(id);
    for (const candidate of runs) {
      if (!linked.has(candidate) && candidate.mode === run.mode && candidate.links.some((id) => ids.has(id)))
        linked.add(candidate);
    }
  }
  return [...linked].sort((a, b) => a.at - b.at);
}
export async function lensApi(demo: boolean, raw: unknown) {
  const parsed = request.safeParse(raw);
  if (!parsed.success) throw Error("无效的 Lens 操作");
  const q = parsed.data;
  if (demo && !["list", "show", "preview"].includes(q.op)) throw Error("示例仅支持离线预览");
  if (q.op === "configure" && q.mode !== lensSettings().mode) configureLens(q.mode);
  if (q.op === "clear") {
    configureLens("off");
    lensFiles(true);
  }
  if(q.op==="steps")return historySteps(q.id);
  const runs = demo ? await (fixtures ??= examples()) : localRuns();
  const get = (id: string) => {
    const run = runs.find((r) => r.id === id);
    if (!run) throw Error("记录已清除或过期，请刷新");
    return run;
  };
  switch (q.op) {
    case "regression": {
      const run = get(q.id);
      const item = run.experiments?.find((e) => e.trial === q.trial);
      if (
        !item?.candidate ||
        !item.snapshot ||
        !run.publicRoutes?.length ||
        (item.results as { incomplete?: boolean }).incomplete
      )
        throw Error("需要已完成的模型对照和已执行的公共导航记录");
      const call = run.calls[item.index!];
      if (!call || item.snapshot !== fingerprint([run.environment, call.id, call.body, call.decisions]))
        throw Error("原始证据发生变化，请重新对照");
      const cloud = await cloudReport();
      if (cloud.status !== "connected") throw Error(cloud.error);
      for (const { bundle, candidate } of run.publicRoutes) {
        const release = cloud.data.releases.find((r) => r.bundleId === bundle && r.candidates.includes(candidate));
        const result = release?.comparison;
        if (!release || result?.mode !== "device") continue;
        const report: DeviceRegression = {
          bundle,
          candidate,
          digest: release.digest,
          reportId: result.reportId,
          dataset: result.dataset,
          passed: result.passed,
          checksFailed: result.failedChecks,
          pairs: result.candidate.runs,
          baselinePassed: result.baseline.passed,
          candidatePassed: result.candidate.passed,
        };
        annotate(run, { regression: { trial: q.trial, report } });
        return { regression: report };
      }
      throw Error("该导航包尚无匹配的真机配对报告");
    }
    case "phone": {
      const selected=get(q.id);
      const linked=chainFor(selected,runs);
      return {steps: commands(linked), linked:linked.filter(r=>phoneCount(r)).length};
    }
    case "review": {
      const run = get(q.id);
      const item = run.experiments?.find(e => e.trial === q.trial);
      if (!item) throw Error("找不到实验记录");
      if (q.status === "通过" && (item.results as {incomplete?: boolean})?.incomplete) throw Error("对照未完成，无法标为通过");
      annotate(run, { review: { trial: q.trial, status: q.status, note: q.note } });
      return { saved: true };
    }
    case "list":
    case "configure":
    case "clear": {
      const settings = demo ? undefined : lensSettings();
      const traces = Object.fromEntries(runs.flatMap(r => r.trace && r.method === "engine" ? [[knowledgeRef(r.trace), r.id]] : []));
      const list=overview(runs);
      const rows=list.rows.map((row,i)=>({...row,phone:phoneCount(runs[i]),phoneNames:phoneNames(runs[i]),
        toolErrors:runs[i].calls.flatMap((c,index)=>c.decisions.filter(d=>d.status==="failed"||d.status==="blocked").map(d=>({name:d.name,call:index+1}))),
        actions:runs[i].events.filter(e=>e.name==="ActionRequested").length}));
      return { ...list, rows, traces, mode: settings?.mode, until: settings?.until, targets: demo ? [] : replayTargets() };
    }
    case "show": {
      const run = get(q.id);
      const changes = run.calls.map((call) => editable(call).map((p) => p.id));
      const chain = chainFor(run, runs).map((r) => ({
        id: r.id,
        method: r.method,
        media: r.calls.some((c) => c.parts.some((p) => p.kind === "附件")),
      }));
      return { run, analysis: inspectRun(run), changes, chain };
    }
    case "preview": {
      const call = get(q.id).calls[q.index];
      if (!call) throw Error("缺少对应的请求");
      return preview(call, q.change);
    }
    case "freeze":
    case "models": {
      if (q.ids.length * q.repeats > 10 || new Set(q.ids).size !== q.ids.length) throw Error("样本重复或超过 10 组");
      const resolve = (target: z.infer<typeof modelTarget>) => {
        const current = sender(target.cap);
        if (
          current.model !== target.model ||
          current.provider !== target.provider ||
          current.revision !== target.revision
        )
          throw Error("模型配置已变化，请刷新后重新预览");
        return current;
      };
      const a = resolve(q.baseline),
        b = resolve(q.candidate);
      if (a.anthropic !== b.anthropic || a.model === b.model) throw Error("请选择同协议的两个不同模型");
      const cases = q.ids.map(get);
      const snapshots = cases.map((run) => {
        requireSnapshot(run);
        const call = run.calls[q.index];
        if (
          !call?.body ||
          !Array.isArray(call.body.messages) ||
          call.protocol !== (a.anthropic ? "anthropic-messages" : "openai-completions")
        )
          throw Error("请选同协议、同轮次的纯文本深度记录");
        if (call.parts.some((p) => p.kind === "附件") || JSON.stringify(call.body).includes('"omitted":true'))
          throw Error("含已隐藏附件，请选纯文本请求");
        const snapshot = fingerprint([run.environment, call.id, call.body, call.decisions]);
        return { id: run.id, snapshot, environment: run.environment, body: call.body, tools: call.tools.length };
      });
      const dataset = fingerprint([snapshots.map((s) => s.snapshot), a.revision, b.revision, q.index, q.repeats]);
      if (q.op === "freeze") return { dataset, snapshots };
      if (q.dataset !== dataset) throw Error("快照或模型已变化，请重新预览");
      const trial = crypto.randomUUID();
      const results = [];
      for (const [i, run] of cases.entries()) {
        const live =
          (target: z.infer<typeof modelTarget>): typeof a.send =>
          (body) => {
            requireSnapshot(run);
            return resolve(target).send(body);
          };
        const experiment = {
          trial,
          at: Date.now(),
          index: q.index,
          dataset,
          snapshot: snapshots[i].snapshot,
          model: a.model,
          provider: a.provider,
          candidate: { model: b.model, provider: b.provider },
        };
        const result = await compare(
          run,
          q.index,
          { remove: [], edits: {} },
          q.repeats,
          live(q.baseline),
          (partial) => {
            annotate(run, { experiment: { ...experiment, results: { ...partial, incomplete: true } } });
          },
          live(q.candidate),
        );
        annotate(run, { experiment: { ...experiment, results: result } });
        results.push({ id: run.id, trial, ...result });
      }
      return { results };
    }
    case "judge":
    case "compare": {
      const target = sender(q.cap);
      if (target.model !== q.model || target.provider !== q.provider) throw Error("配置已变化，请刷新后重新选择");
      const experiment = { trial: crypto.randomUUID(), at: Date.now(), model: q.model, provider: q.provider };
      const live =
        (records: LensRun[]): typeof target.send =>
        (body) => {
          records.forEach(requireSnapshot);
          return target.send(body);
        };
      if (q.op === "judge") {
        const run = get(q.id);
        const chain = chainFor(run, runs);
        if (JSON.stringify(q.chain ?? [run.id]) !== JSON.stringify(chain.map((r) => r.id)))
          throw Error("关联任务已变化，请刷新后核对复核范围");
        if (chain.some((r) => r.calls.some((c) => c.parts.some((p) => p.kind === "附件"))))
          throw Error("关联任务包含附件，仅供离线检查");
        const results = await judge(run, live(chain), target.anthropic, chain, (intent) =>
          annotate(run, { experiment: { ...experiment, results: { intent, incomplete: true } } }),
        );
        annotate(run, { experiment: { ...experiment, results } });
        return results;
      }
      if (q.ids.length * q.repeats > 10) throw Error("单批最多 10 组对照");
      const cases = [...new Set(q.ids)].map(get);
      for (const run of cases) {
        const call = run.calls[q.index];
        if (!call?.body || (call.protocol === "anthropic-messages") !== target.anthropic)
          throw Error("请选同协议、同轮次的纯文本深度记录");
        if (call.parts.some((p) => p.kind === "附件")) throw Error("含已隐藏附件，请选纯文本请求");
        preview(call, q.change);
      }
      const results = [];
      for (const run of cases) {
        const result = await compare(run, q.index, q.change, q.repeats, live([run]), (partial) => {
          annotate(run, {
            experiment: { ...experiment, index: q.index, change: q.change, results: { ...partial, incomplete: true } },
          });
        });
        annotate(run, { experiment: { ...experiment, index: q.index, change: q.change, results: result } });
        results.push({ id: run.id, trial: experiment.trial, ...result });
      }
      return { results };
    }
  }
}
export type LensResponse = Awaited<ReturnType<typeof lensApi>>;
export type LensList = Extract<LensResponse, { rows: unknown }>;
export type LensDetail = Extract<LensResponse, { run: unknown }>;
export type Experiments = Extract<LensResponse, { results: unknown }>;
export type FrozenBatch = Extract<LensResponse, { snapshots: unknown }>;


// Count distinct tasks. A tool shown to the model is not proof of an invocation.
export function usageByCapability(runs: LensRun[]) {
  const result: Record<string, {count:number; run:string; call:number}> = {};
  for (const run of runs) {
    const seen = new Set<string>();
    run.calls.forEach((c,index)=>{
      const add=(key:string)=>{
        if(seen.has(key))return;
        seen.add(key);
        (result[key]??={count:0,run:run.id,call:index+1}).count++;
      };
      for (const d of c.decisions) add("工具|"+d.name);
      for (const p of c.parts) {
        if(p.kind==="技能")add("技能|"+p.id);
        if(p.kind==="系统"||p.kind==="补载")add("规则|"+p.id);
      }
    });
  }
  return result;
}
