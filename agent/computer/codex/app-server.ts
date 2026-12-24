/** Minimal Codex app-server JSON-RPC client used by Loop's P0 probe.
 * The server is deliberately kept behind this seam; P1 can add turns, approvals and events.
 */
import { LOCAL_MODEL_URL } from "../../models/router";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type RpcMessage = { id?: number; method?: string; params?: unknown; result?: any; error?: { message?: string } };
export type AppServerInfo = { threadId: string | null; serverVersion?: string };
export type AppServerRequest = { id: number; method: string; params: any };
export type CodexProviderConfig = {
  id: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  contextWindow?: number;
};

/** Convert a Loop OpenAI-compatible route to Codex's Responses-only provider config. */
export function codexProviderConfig(input: CodexProviderConfig) {
  const local = input.id === "loop_local_llamacpp";
  if (local && input.baseUrl !== LOCAL_MODEL_URL) throw new Error("本机 llama.cpp 地址不匹配");
  if (!local && !/^https:\/\//.test(input.baseUrl)) throw new Error("Codex 服务商必须使用 HTTPS Base URL");
  return {
    model: input.model,
    model_provider: `loop_${input.id}`,
    model_providers: {
      [`loop_${input.id}`]: {
        name: input.id,
        base_url: input.baseUrl.replace(/\/$/, ""),
        env_key: "LOOP_CODEX_KEY",
        wire_api: "responses",
      },
    },
    ...(input.contextWindow ? { model_context_window: input.contextWindow } : {}),
    env: { LOOP_CODEX_KEY: input.apiKey },
    web_search: "disabled",
  };
}

export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private lines: ReturnType<typeof createInterface> | null = null;
  // Keep a small diagnostic tail. Codex writes startup and turn failures to stderr,
  // and dropping that stream turns every crash into the opaque "exited (1)" error.
  private stderrTail = "";

  constructor(private readonly executable: string, private readonly env: Record<string, string> = {}, private readonly onRequest?: (request: AppServerRequest) => Promise<unknown>, private readonly onNotification?: (message: RpcMessage) => void, private readonly onClose?: (error: Error) => void) {}

  async start(timeoutMs = 15_000): Promise<AppServerInfo> {
    if (this.child) throw new Error("Codex app-server 已经启动");
    // Both probes and tasks must ignore the desktop client's inherited CODEX_HOME.
    const home = this.env.CODEX_HOME || join(homedir(), ".loop", "codex", "home");
    mkdirSync(home, { recursive: true });
    const child = spawn(this.executable, ["app-server"], {
      env: { ...process.env, ...this.env, CODEX_HOME: home },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // Codex writes diagnostics to stderr. Drain it so a long-running task cannot
    // block once the pipe's buffer fills. Protocol output remains stdout only.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8_000);
    });
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.receive(line));
    child.once("exit", (code, signal) => {
      const status = code ?? signal ?? "unknown";
      const detail = this.stderrTail.trim();
      const error = new Error(`Codex app-server 已退出（${status}）${detail ? `：${detail}` : ""}`);
      this.close(error);
      this.onClose?.(error);
    });
    child.once("error", (e) => { this.close(e); this.onClose?.(e); });
    const init = await this.request("initialize", {
      clientInfo: { name: "loop", title: "Loop", version: "0.1.46" },
      capabilities: { experimentalApi: true },
    }, timeoutMs);
    this.notify("initialized", {});
    return { threadId: null, serverVersion: init?.serverInfo?.version ?? init?.version };
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (!this.child || this.child.stdin.destroyed) return Promise.reject(new Error("Codex app-server 未启动"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 在 ${timeoutMs}ms 内没有回应`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.child || this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async startThread(params: Record<string, unknown>): Promise<string> {
    const r = await this.request("thread/start", params);
    const id = r?.thread?.id ?? r?.id;
    if (typeof id !== "string" || !id) throw new Error("Codex app-server 没有返回 thread id");
    return id;
  }
  async startTurn(threadId: string, input: string): Promise<string> {
    const r = await this.request("turn/start", { threadId, input: [{ type: "text", text: input }] });
    const id = r?.turn?.id ?? r?.id;
    if (typeof id !== "string" || !id) throw new Error("Codex app-server 没有返回 turn id");
    return id;
  }
  interrupt(threadId: string, turnId: string): void { this.notify("turn/interrupt", { threadId, turnId }); }
  steer(threadId: string, text: string): void { this.notify("turn/steer", { threadId, input: [{ type: "text", text }] }); }

  async stop(): Promise<void> {
    if (!this.child) return;
    this.close(new Error("Codex app-server 已关闭"));
    if (!this.child.killed) this.child.kill();
    this.child = null;
    this.lines?.close();
    this.lines = null;
  }

  private receive(line: string): void {
    let msg: RpcMessage;
    try { msg = JSON.parse(line); } catch { return; }
    if (typeof msg.id !== "number") { this.onNotification?.(msg); return; }
    if (msg.method) {
      if (!this.onRequest) return;
      this.onRequest({ id: msg.id, method: msg.method, params: msg.params ?? {} }).then((result) => this.reply(msg.id!, result)).catch((error) => this.replyError(msg.id!, error));
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message ?? "Codex app-server 请求失败"));
    else p.resolve(msg.result);
  }

  private reply(id: number, result: unknown): void { this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
  private replyError(id: number, error: unknown): void { this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }) + "\n"); }

  private close(error: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(error);
      this.pending.delete(id);
    }
  }
}

export async function probeCodex(executable: string, env: Record<string, string> = {}): Promise<AppServerInfo> {
  const server = new CodexAppServer(executable, env);
  try { return await server.start(); } finally { await server.stop(); }
}
