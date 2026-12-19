import { CodexAppServer, codexProviderConfig, type AppServerRequest } from "./app-server";

export type ComputerTaskRequest = {
  taskId: string; goal: string; workdir: string; executable: string; model: string; baseUrl: string; apiKey: string;
  contextWindow?: number; readOnly?: boolean; network?: boolean; resumeThreadId?: string;
};
export type ComputerEvent = { taskId: string; kind: string; text?: string; payload?: unknown };

type Active = { server: CodexAppServer; threadId: string; turnId: string; abort: AbortController };
const active = new Map<string, Active>();

function event(taskId: string, kind: string, payload: unknown, emit: (e: ComputerEvent) => void) {
  const p = payload as any;
  const text = p?.text ?? p?.message ?? p?.command ?? p?.changes?.map((x: any) => `${x.kind} ${x.path}`).join(", ");
  emit({ taskId, kind, ...(text ? { text } : {}), payload });
}

export async function runComputerTask(req: ComputerTaskRequest, emit: (e: ComputerEvent) => void, env: Record<string, string> = {}): Promise<void> {
  const abort = new AbortController();
  const cfg = codexProviderConfig({ id: "loop", model: req.model, baseUrl: req.baseUrl, apiKey: req.apiKey, contextWindow: req.contextWindow });
  const onRequest = async (r: AppServerRequest) => {
    if (r.method.endsWith("requestApproval") || r.method === "item/permissions/requestApproval") {
      event(req.taskId, "approval", r.params, emit);
      // P1's safe default: only pre-authorized workspace operations proceed.
      return { decision: "deny" };
    }
    if (r.method === "item/tool/requestUserInput") { event(req.taskId, "question", r.params, emit); return { answers: {} }; }
    event(req.taskId, "request", r.params, emit);
    throw new Error(`Codex 请求未支持的宿主能力：${r.method}`);
  };
  let finish: ((ok: boolean, message?: string) => void) | null = null;
  const done = new Promise<void>((resolve, reject) => { finish = (ok, message) => ok ? resolve() : reject(new Error(message ?? "Codex 回合失败")); });
  const server = new CodexAppServer(req.executable, { ...env, ...cfg.env, ...{ CODEX_HOME: env.CODEX_HOME ?? "" } }, onRequest, (message) => {
    if (message.method) {
      event(req.taskId, message.method, message.params, emit);
      if (message.method === "turn/completed") finish?.(true);
      if (message.method === "turn/failed") finish?.(false, (message.params as any)?.error?.message);
    }
  });
  const original = server as any;
  try {
    const info = await server.start();
    const threadId = req.resumeThreadId || await server.startThread({ model: req.model, cwd: req.workdir, sandbox: req.readOnly ? "read-only" : "workspace-write", approvalPolicy: "on-request", config: { ...cfg.model_providers, model_context_window: cfg.model_context_window, web_search: "disabled", network_access: !!req.network } });
    const turnId = await server.startTurn(threadId, `${req.goal}\n\n只在工作目录内工作：${req.workdir}。用中文汇报进度和结果。`);
    active.set(req.taskId, { server, threadId, turnId, abort });
    event(req.taskId, "started", { threadId, serverVersion: info.serverVersion }, emit);
    // app-server events are delivered as notifications; the client request callback handles approvals,
    // while the process itself remains alive until turn/completed or turn/failed.
    await done;
    event(req.taskId, "finished", { status: "done" }, emit);
  } catch (e) {
    event(req.taskId, "finished", { status: abort.signal.aborted ? "stopped" : "failed", error: e instanceof Error ? e.message : String(e) }, emit);
  } finally {
    active.delete(req.taskId);
    await server.stop();
  }
}

export function stopComputerTask(taskId: string): boolean { const x = active.get(taskId); if (!x) return false; x.abort.abort(); x.server.interrupt(x.threadId, x.turnId); return true; }
export function steerComputerTask(taskId: string, text: string): boolean { const x = active.get(taskId); if (!x) return false; x.server.steer(x.threadId, text); return true; }
