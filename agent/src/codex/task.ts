import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { callHost } from "../host";
import { CodexAppServer, codexProviderConfig, type AppServerRequest } from "./app-server";

export type ComputerTaskRequest = {
  taskId: string; goal: string; workdir: string; executable: string; model: string; baseUrl: string; apiKey: string;
  contextWindow?: number; readOnly?: boolean; network?: boolean; resumeThreadId?: string;
};
export type ComputerEvent = { taskId: string; kind: string; text?: string; payload?: unknown };

type Active = { server: CodexAppServer; threadId: string; turnId: string; abort: AbortController; finish: (ok: boolean, message?: string) => void };
const active = new Map<string, Active>();
const starting = new Set<string>();
const stopping = new Set<string>();

export function approvalResponse(method: string, decision: any, params: any): unknown {
  const d = decision?.decision;
  if (method === "item/permissions/requestApproval") {
    const allowed = d === "once" || d === "thread" || d === "always";
    return { permissions: allowed ? (params.permissions ?? { network: null, fileSystem: null }) : { network: null, fileSystem: null }, scope: d === "thread" || d === "always" ? "session" : "turn", strictAutoReview: false };
  }
  // Newer Codex versions offer a durable exec-policy amendment. Returning
  // acceptForSession only covers the current session and makes the same
  // command prompt again on the next turn.
  if (d === "always") {
    const amendment = params?.availableDecisions?.acceptWithExecpolicyAmendment?.execpolicy_amendment;
    if (Array.isArray(amendment) && amendment.length > 0) {
      return { decision: "acceptWithExecpolicyAmendment", execpolicy_amendment: amendment };
    }
    return { decision: "acceptForSession" };
  }
  return d === "thread" ? { decision: "acceptForSession" } : d === "once" ? { decision: "accept" } : { decision: "decline" };
}


function event(taskId: string, kind: string, payload: unknown, emit: (e: ComputerEvent) => void) {
  const p = payload as any;
  const text = p?.text ?? p?.delta ?? p?.message ?? p?.command ?? p?.changes?.map((x: any) => `${x.kind} ${x.path}`).join(", ");
  emit({ taskId, kind, ...(text ? { text } : {}), payload });
}

export function codexThreadConfig(cfg: ReturnType<typeof codexProviderConfig>, network: boolean) {
  return {
    model_provider: cfg.model_provider,
    model_providers: cfg.model_providers,
    ...(cfg.model_context_window ? { model_context_window: cfg.model_context_window } : {}),
    web_search: "disabled",
    network_access: !!network,
  };
}

export async function runComputerTask(req: ComputerTaskRequest, emit: (e: ComputerEvent) => void, env: Record<string, string> = {}): Promise<void> {
  const abort = new AbortController();
  starting.add(req.taskId);
  const wasStopped = () => abort.signal.aborted || stopping.has(req.taskId);
  const cfg = codexProviderConfig({ id: "loop", model: req.model, baseUrl: req.baseUrl, apiKey: req.apiKey, contextWindow: req.contextWindow });
  const onRequest = async (r: AppServerRequest) => {
    if (r.method.endsWith("requestApproval") || r.method === "item/permissions/requestApproval") {
      event(req.taskId, "approval", r.params, emit);
      const decision = await callHost("computer_approval", { taskId: req.taskId, kind: r.method, params: r.params });
    return approvalResponse(r.method, decision, r.params);
    }
    if (r.method === "item/tool/requestUserInput") {
      event(req.taskId, "question", r.params, emit);
      const answer = await callHost("computer_question", { taskId: req.taskId, params: r.params });
      return answer?.response ?? { answers: {} };
    }
    event(req.taskId, "request", r.params, emit);
    throw new Error(`Codex 请求未支持的宿主能力：${r.method}`);
  };
  let finish: ((ok: boolean, message?: string) => void) | null = null;
  let completion: any = null;
  let answer = "";
  const done = new Promise<void>((resolve, reject) => { finish = (ok, message) => ok ? resolve() : reject(new Error(message ?? "Codex 回合失败")); });
  const isolatedHome = env.CODEX_HOME || join(homedir(), ".loop", "codex", "home");
  mkdirSync(isolatedHome, { recursive: true });
  const server = new CodexAppServer(req.executable, { ...env, ...cfg.env, CODEX_HOME: isolatedHome }, onRequest, (message) => {
    if (message.method) {
      event(req.taskId, message.method, message.params, emit);
      const p = message.params as any;
      if (message.method === "item/agentMessage/delta" || message.method === "item/assistantMessage/delta") {
        const delta = typeof p?.delta === "string" ? p.delta : typeof p?.text === "string" ? p.text : "";
        answer += delta;
      }
      if (message.method === "turn/completed") { completion = message.params; finish?.(true); }
      if (message.method === "turn/failed" || message.method === "turn/aborted") {
        finish?.(false, p?.error?.message ?? p?.turn?.error?.message ?? "Codex 回合被中断");
      }
    }
  }, (error) => finish?.(false, error.message));
  try {
    const info = await server.start();
    if (wasStopped()) throw new Error("用户停止了任务");
    const threadId = req.resumeThreadId || await server.startThread({
      model: req.model,
      cwd: req.workdir,
      sandbox: req.readOnly ? "read-only" : "workspace-write",
      approvalPolicy: "on-request",
      config: codexThreadConfig(cfg, !!req.network),
    });
    if (wasStopped()) throw new Error("用户停止了任务");
    const turnId = await server.startTurn(threadId, `${req.goal}\n\n只在工作目录内工作：${req.workdir}。用中文汇报进度和结果。`);
    if (wasStopped()) throw new Error("用户停止了任务");
    active.set(req.taskId, { server, threadId, turnId, abort, finish: (ok, message) => finish?.(ok, message) });
    event(req.taskId, "started", { threadId, serverVersion: info.serverVersion }, emit);
    // app-server events are delivered as notifications; the client request callback handles approvals,
    // while the process itself remains alive until turn/completed or turn/failed.
    await done;
    const summary = completion?.summary ?? completion?.message ?? completion?.turn?.summary ?? completion?.turn?.result ?? (answer.trim() || undefined);
    event(req.taskId, "finished", { status: "done", ...(typeof summary === "string" ? { summary } : {}) }, emit);
  } catch (e) {
    event(req.taskId, "finished", { status: wasStopped() ? "stopped" : "failed", error: e instanceof Error ? e.message : String(e) }, emit);
  } finally {
    active.delete(req.taskId);
    starting.delete(req.taskId);
    stopping.delete(req.taskId);
    await server.stop();
  }
}

export function stopComputerTask(taskId: string): boolean {
  const x = active.get(taskId);
  if (!x) {
    if (!starting.has(taskId)) return false;
    stopping.add(taskId);
    return true;
  }
  x.abort.abort();
  // Resolve the local wait immediately. The interrupt notification is best effort
  // and may arrive after the process has already been closed.
  x.finish(false, "用户停止了任务");
  x.server.interrupt(x.threadId, x.turnId);
  return true;
}
export function steerComputerTask(taskId: string, text: string): boolean { const x = active.get(taskId); if (!x) return false; x.server.steer(x.threadId, text); return true; }
