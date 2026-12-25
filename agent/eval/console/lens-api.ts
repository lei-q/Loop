import { z } from "zod";
import { annotate, configureLens, lensFiles, lensSettings, readLens, type LensRun } from "../../../shared/lens";
import { inspectRun, overview } from "./lens-analysis";
import { changeSchema, compare, editable, examples, judge, preview, replayTargets, sender } from "./lens-lab";

const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }),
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
function localRuns() {
  const runs = readLens();
  const parents = new Map<string, LensRun>();
  for (const run of runs) {
    if (run.method !== "chat" || run.wake) continue;
    for (const link of run.links) parents.set(link, run);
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
export async function lensApi(demo: boolean, raw: unknown) {
  const parsed = request.safeParse(raw);
  if (!parsed.success) throw Error("无效的 Lens 操作");
  const q = parsed.data;
  if (demo && !["list", "show", "preview"].includes(q.op)) throw Error("示例仅支持离线预览");
  if (q.op === "configure") configureLens(q.mode);
  if (q.op === "clear") {
    configureLens("off");
    lensFiles(true);
  }
  const runs = demo ? await (fixtures ??= examples()) : localRuns();
  const get = (id: string) => {
    const run = runs.find((r) => r.id === id);
    if (!run) throw Error("记录已清除或过期，请刷新");
    return run;
  };
  switch (q.op) {
    case "review": {
      const run = get(q.id);
      if (!run.experiments?.some((e) => e.trial === q.trial)) throw Error("找不到实验记录");
      annotate(run, { review: { trial: q.trial, status: q.status, note: q.note } });
      return { saved: true };
    }
    case "list":
    case "configure":
    case "clear": {
      const settings = demo ? undefined : lensSettings();
      return { ...overview(runs), mode: settings?.mode, until: settings?.until, targets: demo ? [] : replayTargets() };
    }
    case "show": {
      const run = get(q.id);
      const changes = run.calls.map((call) => editable(call).map((p) => p.id));
      return { run, analysis: inspectRun(run), changes };
    }
    case "preview": {
      const call = get(q.id).calls[q.index];
      if (!call) throw Error("缺少对应的请求");
      return preview(call, q.change);
    }
    case "judge":
    case "compare": {
      const target = sender(q.cap);
      if (target.model !== q.model || target.provider !== q.provider) throw Error("配置已变化，请刷新后重新选择");
      const experiment = { trial: crypto.randomUUID(), at: Date.now(), model: q.model, provider: q.provider };
      if (q.op === "judge") {
        const run = get(q.id);
        const results = await judge(run, target.send, target.anthropic);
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
        const result = await compare(run, q.index, q.change, q.repeats, target.send);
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
