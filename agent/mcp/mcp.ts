/**
 * MCP servers the user added: one connection per server, opened when first needed and kept,
 * dropped when its settings change, reopened after a crash. Every failure comes back as an Error
 * with a sentence the user can act on (nothing here may take the model process down).
 */
import { McpAuthRequiredError, McpClient, McpConnectionClosedError, McpTimeoutError, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { CallToolResult, McpTransport, Tool } from "@earendil-works/pi-mcp";

export interface ServerCfg {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** The user's own level for a tool. */
  tools?: Record<string, string>;
}

export const CONNECT_MS = 20_000;
export const CALL_MS = 60_000;
/** After this many failed connects in a row (same settings) it stops trying until told to. */
export const MAX_FAILURES = 3;

/** What a local server gets from this process: the basics to run, nothing else (no API keys, no tokens). */
const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TERM", "TZ",
  "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "COMSPEC", "PATHEXT", "PROGRAMFILES", "HOMEDRIVE", "HOMEPATH"];

export function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of BASE_ENV) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Same settings, same connection. The user's tool levels don't change how it connects. */
const keyOf = (c: ServerCfg) => JSON.stringify([c.command ?? "", c.args ?? [], c.env ?? {}, c.cwd ?? "", c.url ?? "", c.headers ?? {}]);

interface Conn {
  key: string;
  client: McpClient;
  tools: Tool[];
  transport: McpTransport;
  stderr: () => string;
}

/** What went wrong, as a sentence. */
export function explainMcpError(name: string, e: unknown, cfg?: ServerCfg): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof McpTimeoutError) return `「${name}」没有及时回应（超过 ${CONNECT_MS / 1000} 秒）。第一次用 npx 启动要下载，可以稍后再试`;
  if (e instanceof McpConnectionClosedError) return `「${name}」启动后马上退出了。把它的命令放到终端里跑一遍，看它说了什么`;
  if (e instanceof McpAuthRequiredError) return `「${name}」要先登录授权，Loop 暂时不支持这种方式（可以在请求头里放令牌）`;
  if (/ENOENT|not found|Executable not found/i.test(msg) && cfg?.command) {
    return cfg.command.includes("/") || cfg.command.includes("\\")
      ? `找不到命令「${cfg.command}」：这个位置没有文件`
      : `找不到命令「${cfg.command}」：它没有装，或者不在 Loop 能找到的位置。可以改成完整路径（比如 /opt/homebrew/bin/${cfg.command}）`;
  }
  return `「${name}」出错了：${msg}`;
}

export class McpManager {
  private conns = new Map<string, Promise<Conn>>();
  private failed = new Map<string, { key: string; n: number; error: string }>();

  /** The open connection for a server, opening it when needed. */
  private open(name: string, cfg: ServerCfg): Promise<Conn> {
    const key = keyOf(cfg);
    const have = this.conns.get(name);
    if (have) {
      // Same settings: reuse (even while it is still connecting). Changed: drop the old one.
      const same = have.then((c) => c.key === key, () => false);
      return same.then((ok) => (ok ? have : this.reopen(name, cfg, key)));
    }
    return this.reopen(name, cfg, key);
  }

  private reopen(name: string, cfg: ServerCfg, key: string): Promise<Conn> {
    const f = this.failed.get(name);
    if (f && f.key === key && f.n >= MAX_FAILURES) return Promise.reject(new Error(`${f.error}（已经试了 ${f.n} 次，在设置里点「重新连接」再试）`));
    if (f && f.key !== key) this.failed.delete(name);
    const old = this.conns.get(name);
    if (old) old.then((c) => c.client.close(), () => {}).catch(() => {});
    const p = this.connect(name, cfg, key).then(
      (c) => {
        this.failed.delete(name);
        c.client.onClose(() => {
          // A dropped connection is reopened by the next call.
          if (this.conns.get(name) === p) this.conns.delete(name);
        });
        return c;
      },
      (e) => {
        if (this.conns.get(name) === p) this.conns.delete(name);
        const prev = this.failed.get(name);
        const error = explainMcpError(name, e, cfg);
        this.failed.set(name, { key, n: prev && prev.key === key ? prev.n + 1 : 1, error });
        throw new Error(error);
      },
    );
    this.conns.set(name, p);
    return p;
  }

  private async connect(name: string, cfg: ServerCfg, key: string): Promise<Conn> {
    let stderr = "";
    const transport: McpTransport = cfg.url
      ? new StreamableHttpTransport({ url: cfg.url, headers: cfg.headers })
      : new StdioTransport({
          command: cfg.command ?? "",
          args: cfg.args ?? [],
          cwd: cfg.cwd || undefined,
          inheritEnv: false,
          env: { ...baseEnv(), ...(cfg.env ?? {}) },
          onStderr: (s) => { stderr = (stderr + s).slice(-2000); },
        });
    const client = new McpClient({ name: "loop", version: "1" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const tools = await Promise.race([
        (async () => {
          await client.connect(transport);
          return client.listTools({ timeoutMs: CONNECT_MS });
        })(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new McpTimeoutError(CONNECT_MS)), CONNECT_MS); }),
      ]);
      return { key, client, tools, transport, stderr: () => stderr };
    } catch (e) {
      await client.close().catch(() => {});
      // What the program printed on its way out is usually the real reason.
      if (stderr.trim() && e instanceof McpConnectionClosedError) throw new Error(`${explainMcpError(name, e, cfg)}。它说：${stderr.trim().split("\n").slice(-3).join(" / ").slice(0, 300)}`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The tools a server offers (connecting first). */
  async tools(name: string, cfg: ServerCfg): Promise<Tool[]> {
    return (await this.open(name, cfg)).tools;
  }

  async call(name: string, cfg: ServerCfg, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const c = await this.open(name, cfg);
    try {
      return await c.client.callTool(tool, args, { signal, timeoutMs: CALL_MS });
    } catch (e) {
      if (e instanceof McpTimeoutError) throw Object.assign(new Error(`「${name}」的「${tool}」超过 ${CALL_MS / 1000} 秒没有结果，已放弃`), {outcomeUnknown:true});
      if (e instanceof McpConnectionClosedError) {
        this.conns.delete(name);
        throw Object.assign(new Error(`「${name}」中途断开了，请先核对执行结果`), {outcomeUnknown:true});
      }
      throw e;
    }
  }

  /** Forget failures and drop the connection: the next use starts fresh (设置 → 重新连接). */
  async restart(name: string) {
    this.failed.delete(name);
    const c = this.conns.get(name);
    this.conns.delete(name);
    if (c) await c.then((x) => x.client.close(), () => {}).catch(() => {});
  }

  /** Close what is no longer in the settings. */
  async keepOnly(names: string[]) {
    for (const n of [...this.conns.keys()]) if (!names.includes(n)) await this.restart(n);
  }

  async closeAll() {
    for (const n of [...this.conns.keys()]) await this.restart(n);
  }

  /** For 设置: connect once and say what is there. Never throws. */
  async test(name: string, cfg: ServerCfg): Promise<{ ok: true; tools: Tool[] } | { ok: false; error: string }> {
    await this.restart(name);
    try {
      return { ok: true, tools: await this.tools(name, cfg) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
}

export const mcp = new McpManager();
