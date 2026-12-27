// Shared by the Bun agent and Node/Bun phone engine. One append-only file per
// run keeps concurrent RPCs separate. Only the local console changes the switch.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type LensMode = "off" | "stats" | "deep";
type Settings = { mode: LensMode; until: number; generation: string };
export type Payload = Record<string, any>;
export type Section = { id: string; text: string; kind?: string; source?: string; reason?: string };
export type Component = Omit<Section, "text"> & { kind: string; chars: number; rev: string; text?: string };
export type Decision = { name: string; id: string; args?: unknown; status?: string; result?: unknown; errand?: string };
export type LensCall = {
  id: string;
  at: number;
  role: string;
  model: string;
  protocol: string;
  stop: string;
  ms?: number;
  input?: number;
  output?: number;
  cached?: number;
  status?: number;
  parts: Component[];
  tools: string[];
  decisions: Decision[];
  chars: number;
  body?: Payload;
  text?: string;
  omitted?: string;
  requestChars?: number;
};
export type LensRun = {
  id: string;
  at: number;
  method: string;
  mode: LensMode;
  route?: string;
  thread?: string;
  question?: string;
  previous?: string;
  task?: string;
  wake?: boolean;
  links: string[];
  calls: LensCall[];
  events: { at: number; name: string; status: string }[];
  answer?: string;
  outcome?: string;
  trace?: string;
  costCny?: number;
  experiments?: Experiment[];
  environment?: string;
  publicRoutes?: { bundle: string; candidate: string }[];
};
export type DeviceRegression = {
  bundle: string;
  candidate: string;
  digest: string;
  reportId: string;
  dataset: string;
  passed: boolean;
  checksFailed: string[];
  pairs: number;
  baselinePassed: number;
  candidatePassed: number;
};
export type Experiment = {
  trial: string;
  candidate?: { model: string; provider: string };
  snapshot?: string;
  dataset?: string;
  regression?: DeviceRegression;
  at: number;
  model: string;
  provider: string;
  index?: number;
  results: unknown;
  change?: unknown;
  status?: string;
  note?: string;
};
const day = 86400_000;
const root = () => resolve(process.env.LOOP_LENS_DIR || join(homedir(), ".loop", "lens"));
const off: Settings = { mode: "off", until: 0, generation: "" };
export function lensSettings(): Settings {
  // Test runners must explicitly use a fixture directory to capture requests.
  if (!process.env.LOOP_LENS_DIR && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test")) return off;
  try {
    const file = join(root(), "mode.json");
    if (!existsSync(file)) return off;
    const s = JSON.parse(readFileSync(file, "utf8"));
    if ((s.mode === "stats" || s.mode === "deep") && s.until > Date.now() && typeof s.generation === "string") return s;
  } catch {
    /* Missing or damaged switch disables collection. */
  }
  return off;
}
export function configureLens(mode: LensMode) {
  if (!["off", "stats", "deep"].includes(mode)) throw Error("未知采集方式");
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const settings = { mode, until: Date.now() + (mode === "deep" ? day : 7 * day), generation: randomUUID() };
  const tmp = join(root(), settings.generation + ".tmp");
  writeFileSync(tmp, JSON.stringify(settings), { mode: 0o600, flag: "wx" });
  renameSync(tmp, join(root(), "mode.json"));
  return settings;
}
export function lensFiles(clear = false) {
  const dir = root();
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  let bytes = 0;
  for (const name of readdirSync(dir).sort().reverse()) {
    const match = /^(\d{13})-[a-f0-9-]{36}-(deep|stats)\.jsonl$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try {
      const age = Date.now() - Number(match[1]);
      if (clear || age > (match[2] === "deep" ? day : 7 * day) || files.length >= 500) {
        unlinkSync(path);
        continue;
      }
      const size = statSync(path).size;
      if (bytes + size > 48 * 1024 ** 2) unlinkSync(path);
      else {
        bytes += size;
        files.push(path);
      }
    } catch (error) {
      if (clear && existsSync(path)) throw error;
    }
  }
  return files;
}
export function readLens(): LensRun[] {
  const runs: LensRun[] = [];
  for (const file of lensFiles()) {
    try {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.pop(); // Ignore a partial final write.
      const run: LensRun = JSON.parse(lines.shift()!);
      const calls = new Map<string, LensCall>();
      for (const line of lines) {
        const { call, update, event, meta, experiment, review, regression } = JSON.parse(line);
        if (call) calls.set(call.id, call);
        if (update && calls.has(update.id)) Object.assign(calls.get(update.id)!, update);
        if (event) run.events.push(event);
        if (experiment) {
          const existing = run.experiments?.find((e) => e.trial === experiment.trial);
          if (existing) {
            if (experiment.results?.incomplete && experiment.results?.side) {
              const saved = existing.results as Payload;
              saved.steps.push(experiment.results);
            } else Object.assign(existing, experiment);
          } else if (experiment.results?.incomplete && experiment.results?.side) {
            (run.experiments ??= []).push({ ...experiment, results: { incomplete: true, steps: [experiment.results] } });
          } else (run.experiments ??= []).push(experiment);
        }
        if (regression) {
          const item = run.experiments?.find(e => e.trial === regression.trial);
          if (item) item.regression = regression.report;
        }
        if (review) {
          const item = run.experiments?.find((e) => e.trial === review.trial);
          if (item) Object.assign(item, review);
        }
        if (meta) Object.assign(run, meta);
      }
      run.calls = [...calls.values()];
      runs.push(run);
    } catch {
      /* Corrupt or expired snapshot. */
    }
  }
  return runs;
}
// Append annotations to the same local record so retention and deletion are shared.
export function annotate(
  run: LensRun,
  data: { experiment: Experiment } | { regression: {trial:string;report:DeviceRegression} } | { review: Pick<Experiment, "trial" | "status" | "note"> },
) {
  const path = requireSnapshot(run);
  const line = JSON.stringify(clean(data)) + "\n";
  if (statSync(path).size + Buffer.byteLength(line) > 16 * 1024 ** 2) throw Error("本次记录已达到实验存储上限");
  appendFileSync(path, line, { flag: "a", mode: 0o600 });
}
export function requireSnapshot(run: LensRun) {
  const path = lensFiles().find((file) => file.endsWith(run.at + "-" + run.id + "-deep.jsonl"));
  if (!path) throw Error("原任务已过期、清除或未深度采集");
  return path;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
export function redactText(text: string) {
  return text
    .replace(/data:[^,\s]+;base64,[\w+/=]+/gi, "[附件]")
    .replace(/(?:Bearer\s+|\bsk-)[\w~+./=-]+/gi, "[凭证]")
    .replace(
      /(?:密码|口令|验证码|密钥|password|secret|(?:access[_-]?)?token|api[_-]?key|authorization|cookie)["']?\s*[:：=是]\s*["']?[^\s，,。;；"'}]+/gi,
      "[凭证]",
    )
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[链接]")
    .replace(/[\w.+-]+@[\w.-]+\.\w+/g, "[邮箱]")
    .replace(/\b1[3-9]\d{9}\b|\b\d{15,19}\b/g, "[号码]");
}
const privateField =
  /^(?:headers?|authorization|cookie|(?:access|refresh)?[_-]?token|password|secret|api[_-]?key|signature|reasoning(?:_content)?|thinking|encrypted_content)$/i;
export function clean(value: unknown, depth = 0): any {
  if (depth > 64) return "[嵌套过深]";
  if (typeof value === "string") {
    // OpenAI serializes tool inputs and outputs as JSON strings inside messages.
    if (/^\s*[\[{]/.test(value)) {
      try {
        return JSON.stringify(clean(JSON.parse(value), depth + 1));
      } catch {
        /* plain text */
      }
    }
    return redactText(value);
  }
  if (!value || typeof value !== "object") return value;
  if (ArrayBuffer.isView(value)) return "[附件]";
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1)).filter((item) => item !== undefined);
  const type = (value as Payload).type;
  if (/^(?:thinking|redacted_thinking|reasoning)$/.test(type)) return undefined;
  if (/^(?:image|image_url|file|document|input_audio)$/.test(type)) return { type, omitted: true };
  const result: Payload = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (privateField.test(key)) continue;
    if (
      typeof item === "string" &&
      (/^(?:image|base64|screenshot|file_data|png)$/i.test(key) || (key === "data" && item.length > 128))
    )
      result[key] = "[附件]";
    else result[key] = clean(item, depth + 1);
  }
  return result;
}

export function toolName(tool: Payload) {
  return String(tool.function?.name ?? tool.name ?? "unknown");
}
export function decompose(body: Payload, sections: Section[], deep: boolean) {
  const parts: Component[] = [];
  function add(kind: string, id: string, text: string, section?: Section) {
    if (!text.trim()) return;
    parts.push({
      kind,
      id,
      chars: text.length,
      rev: hash(text),
      source: section?.source,
      ...(deep ? { text, reason: section?.reason } : {}),
    });
  }
  function split(kind: string, id: string, text: string) {
    if (kind === "工具结果" && text.startsWith("{")) {
      try {
        const { instructions, ...fields } = JSON.parse(text);
        if (
          typeof instructions === "string" &&
          instructions &&
          sections.some((p) => p.kind === "补载" && instructions.includes(p.text))
        ) {
          split(kind, id, instructions);
          if (Object.keys(fields).length) add(kind, id, JSON.stringify(fields));
          return;
        }
      } catch {
        /* Plain tool result. */
      }
    }
    let rest = text;
    for (const section of sections) {
      const target =
        section.kind === "补载" ? "工具结果" : section.kind === "系统" || section.kind === "技能" ? "系统" : "任务上下文";
      if (!section.text || kind !== target) continue;
      const pos =
        section.kind === "用户原话" || section.kind === "系统通知"
          ? rest.lastIndexOf(section.text)
          : rest.indexOf(section.text);
      if (pos < 0) continue;
      const prefix = rest.slice(0, pos);
      const history = kind === "任务上下文" ? prefix.lastIndexOf("\n对话：\n") : -1;
      if (history >= 0) {
        add(kind, id, prefix.slice(0, history));
        add("历史", "对话", prefix.slice(history));
      } else add(kind, id, prefix);
      add(section.kind ?? kind, section.id, section.text, section);
      rest = rest.slice(pos + section.text.length);
    }
    if (kind === "任务上下文" && rest.includes("当前子目标：")) {
      for (const block of rest.split(
        /\n(?=任务：|当前子目标：|完成标志：|长期记忆|相关背景及限制|可用技能|本次运行已用时|最近几步：|以往经验：|反馈：|屏幕元素：)/,
      )) {
        const label = block.match(
          /^(目标应用|任务|当前子目标|完成标志|长期记忆|相关背景及限制|可用技能|本次运行已用时|最近几步|以往经验|反馈|屏幕元素)/,
        )?.[1];
        add(label || kind, label || id, block, { id, text: block, source: "engine/src/models/planner.ts" });
      }
    } else add(kind, id, rest);
  }
  function content(kind: string, id: string, value: any) {
    for (const block of Array.isArray(value) ? value : [value]) {
      if (!block) continue;
      if (typeof block === "string") split(kind, id, block);
      else if (block.type === "text") split(kind, id, block.text);
      else if (block.omitted) add("附件", block.type, "[附件]");
      else if (block.type === "tool_result") content("工具结果", block.tool_use_id, block.content);
      else add(kind, block.type || id, JSON.stringify(block));
    }
  }
  content("系统", "system", body.system);
  const messages = body.messages ?? [];
  const last = messages.findLastIndex((m: Payload) => m.role === "user" && !m.content?.[0]?.tool_use_id);
  messages.forEach((m: Payload, index: number) => {
    const kind = ["system", "developer"].includes(m.role)
      ? "系统"
      : m.role === "tool"
        ? "工具结果"
        : index === last
          ? "任务上下文"
          : "历史";
    content(kind, m.role + " · " + (index + 1), m.content);
    if (m.tool_calls) add("历史", "tool_calls", JSON.stringify(m.tool_calls));
  });
  for (const tool of body.tools ?? []) add("工具定义", toolName(tool), JSON.stringify(tool));
  return parts;
}

type Scope = {
  run: LensRun;
  sections: Section[];
  settings: Settings;
  file: string;
  size: number;
  pending: Map<string, LensCall>;
};
const scope = new AsyncLocalStorage<Scope>();
const deep = (s: Scope) => s.settings.mode === "deep";
function persist(s: Scope, row: unknown) {
  try {
    if (s.size >= 12 * 1024 ** 2 || lensSettings().generation !== s.settings.generation) return;
    const line = JSON.stringify(row) + "\n";
    if (!s.size) {
      lensFiles();
      writeFileSync(s.file, JSON.stringify(s.run) + "\n", { mode: 0o600, flag: "wx" });
    } else if (!existsSync(s.file)) return;
    s.size += Buffer.byteLength(line);
    if (s.size >= 12 * 1024 ** 2) {
      appendFileSync(s.file, JSON.stringify({ meta: { outcome: "记录达到 12 MiB 上限，后续缺失" } }) + "\n", { mode: 0o600 });
      return;
    }
    appendFileSync(s.file, line, { mode: 0o600 });
  } catch {
    /* Diagnostic I/O must never interrupt a model call. */
  }
}
export function withLens<T>(
  method: string,
  input: {
    threadId?: string;
    task?: string;
    trace?: string;
    environment?: unknown;
    errand?: string;
    wake?: { completed?: string[]; ended?: string[] } | null;
    messages?: { role: string; text: string }[];
  },
  fn: () => Promise<T>,
): Promise<T> {
  const settings = lensSettings();
  if (settings.mode === "off") return fn();
  const run: LensRun = { id: randomUUID(), at: Date.now(), method, mode: settings.mode, links: [], calls: [], events: [] };
  const file = join(root(), [run.at, run.id, settings.mode].join("-") + ".jsonl");
  const s: Scope = { run, sections: [], settings, file, size: 0, pending: new Map() };
  try {
    if (input.threadId) run.thread = hash(input.threadId);
    if (input.trace) run.trace = input.trace;
    if (input.environment && deep(s)) run.environment = hash(JSON.stringify(input.environment));
    if (input.errand) run.links.push(hash(input.errand));
    if (input.wake) {
      run.wake = true;
      run.links.push(...(input.wake.ended ?? input.wake.completed ?? []).map(hash));
    }
    if (deep(s)) {
      const turns = (input.messages ?? [])
        .filter((m) => m.role === "user" && !/^[（【]?系统通知/.test(m.text.trim()))
        .map((m) => clean(m.text.split(/【关联资料|\n（附件：/)[0]!.trim()));
      run.question = turns.at(-1);
      run.previous = turns.at(-2);
      if (input.task) run.task = clean(input.task);
    }
  } catch {
    return fn();
  }
  return scope.run(s, async () => {
    try {
      const result = await fn();
      if (method === "chat" && result) {
        const answer = result as Payload;
        if (deep(s) && typeof answer.text === "string") run.answer = clean(answer.text);
        run.costCny = answer.costCny;
        run.trace = answer.trace?.runId;
      }
      run.outcome ??= "返回";
      return result;
    } catch (error) {
      run.outcome = "失败";
      throw error;
    } finally {
      if (s.size) {
        const { answer, outcome, costCny, trace, route, links } = run;
        persist(s, { meta: { answer, outcome, costCny, trace, route, links } });
      }
    }
  });
}
export function lensSections(route: string, sections: Section[], append = false) {
  const s = scope.getStore();
  if (!s) return;
  s.run.route = route;
  s.sections = append ? s.sections.concat(sections) : sections;
}
export function lensPublicRoute(bundle: string, candidate: string) {
  const s = scope.getStore();
  if (!s || !deep(s) || s.run.method !== "engine" || !/^bnd-[a-f0-9]{16}$/.test(bundle) ||
      !/^cloud\.flow\.[a-f0-9]{12}$/.test(candidate)) return;
  const routes = s.run.publicRoutes ??= [];
  if (routes.length >= 16 || routes.some(r => r.bundle === bundle && r.candidate === candidate)) return;
  routes.push({ bundle, candidate });
  persist(s, { meta: { publicRoutes: routes } });
}

export function lensEvent(name: string, status: string) {
  const s = scope.getStore();
  if (!s) return;
  if (name === "RunFinished") s.run.outcome = status;
  persist(s, { event: { name, status, at: Date.now() } });
}
export function lensResult(id: string, value: unknown, failed: boolean) {
  const s = scope.getStore();
  const call = s?.pending.get(id);
  const decision = call?.decisions.find((d) => d.id === id);
  if (!s || !decision || !call) return;
  try {
    const result = value as Payload | null;
    s.pending.delete(id);
    if (["blocked", "pending", "asking", "queued", "failed"].includes(result?.status)) decision.status = result!.status;
    else decision.status = failed || result?.error || result?.ok === false ? "failed" : "returned";
    if (typeof result?.errandId === "string") {
      decision.errand = hash(result.errandId);
      s.run.links.push(decision.errand);
    }
    if (deep(s) && value !== undefined) decision.result = clean(value);
    persist(s, { update: { id: call.id, decisions: call.decisions }, meta: { links: s.run.links } });
  } catch {
    /* Non-serializable result. */
  }
}
export function lensActive() {
  return !!scope.getStore();
}
export function lensRequest(payload: unknown, protocol: string, role?: string) {
  const s = scope.getStore();
  if (!s) return;
  try {
    const raw = typeof payload === "string" ? JSON.parse(payload) : payload;
    const body = clean(raw);
    const parts = decompose(body, clean(s.sections), deep(s));
    const call: LensCall = {
      id: randomUUID(),
      at: Date.now(),
      role: role ?? s.run.method,
      model: String(body.model),
      protocol,
      stop: "pending",
      parts,
      chars: parts.reduce((n, p) => n + p.chars, 0),
      requestChars: typeof payload === "string" ? payload.length : JSON.stringify(raw).length,
      tools: (body.tools ?? []).map(toolName),
      decisions: [],
    };
    if (deep(s)) {
      if (JSON.stringify(body).length > 512_000) {
        call.omitted = "请求超过 512k 字符，仅保留成分统计";
        for (const p of parts) delete p.text;
      } else call.body = body;
    }
    persist(s, { call });
    return {
      call,
      decision(id: string, name: string, args: unknown) {
        const decision: Decision = { id, name };
        s.pending.set(id, call);
        call.decisions.push(decision);
        if (deep(s)) {
          try {
            decision.args = clean(args ?? {});
          } catch {
            decision.args = "[参数不可序列化]";
          }
        }
      },
      finish(stop: string, text = "", usage?: { input?: number; output?: number; cached?: number }) {
        const update = {
          id: call.id,
          ...usage,
          stop,
          status: call.status,
          ms: Date.now() - call.at,
          decisions: call.decisions,
          text: deep(s) ? clean(text) : undefined,
        };
        Object.assign(call, update);
        persist(s, { update });
      },
    };
  } catch {
    return;
  }
}

// Keep each stream's HTTP attempts separate, including concurrent calls in one RPC.
export class Attempts {
  current?: ReturnType<typeof lensRequest>;
  async send(protocol: string, transport: typeof fetch, input: RequestInfo | URL, init?: RequestInit, role?: string) {
    if (this.current?.call.stop === "pending") this.current.finish("retry");
    this.current = lensRequest(init?.body, protocol, role);
    const request = this.current;
    try {
      const res = await transport(input, init);
      if (request) {
        request.call.status = res.status;
        if (!res.ok) request.finish("HTTP " + res.status);
      }
      return res;
    } catch (e) {
      request?.finish(init?.signal?.aborted ? "aborted" : "network");
      throw e;
    }
  }
}
