/**
 * JSON-RPC 传输层（契约 §1.1）：按行分隔的 JSON，双向请求与通知。
 *
 * 这一层只管三件事：分帧、请求与应答的关联、超时。它不认识任何业务消息——
 * 消息形状由 `protocol.ts` 校验，两边在发出前各自校验一次。
 *
 * 为什么手写而不是用现成库：共享内核零依赖（shared-kernel-standalone），
 * 而且这里只需要契约用到的子集（请求、应答、通知、超时），不需要批处理或流。
 */

import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

export class RpcError extends Error {
  readonly code: number;
  /** 对端附带的细节（如宿主拒绝的分类与原始原因），只做排障用。 */
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** 标准 JSON-RPC 错误码 + 本契约用到的两个。 */
export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** 对端在时限内没有应答（契约 §2.3：`device.act` 超时不得盲目重试）。 */
  timeout: -32000,
  /** 连接已经关闭。 */
  closed: -32001,
  /** 宿主拒绝了一个设备请求（策略 / 底线 / 观察不可用）。与宿主 crates/loop-core/src/engine_host.rs 的 RPC_REFUSED 一致。 */
  refused: -32010,
} as const;

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;

export interface RpcOptions {
  /** 单次请求的默认时限；`request` 可以单条覆盖。 */
  timeoutMs?: number;
  /** 收到无法解析的行：交给调用方记日志，连接继续。 */
  onMalformed?: (line: string, error: Error) => void;
  /** 处理请求的处理器抛错：记下来，同时按 JSON-RPC 约定回内部错误。 */
  onHandlerError?: (method: string, error: Error) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

interface Envelope {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

export class RpcEndpoint {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly timeoutMs: number;
  private readonly onMalformed: (line: string, error: Error) => void;
  private readonly onHandlerError: (method: string, error: Error) => void;
  private readonly decoder = new StringDecoder("utf8");
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, RpcHandler>();
  private buffer = "";
  private nextId = 1;
  private closed = false;

  constructor(input: Readable, output: Writable, opts: RpcOptions = {}) {
    this.input = input;
    this.output = output;
    // 设备观察包含宿主侧的冷启动与有限重试，单次请求可能超过 30 秒。
    // 默认时限覆盖这段恢复窗口，调用方仍可按运行类型显式收紧。
    this.timeoutMs = opts.timeoutMs ?? 180_000;
    this.onMalformed = opts.onMalformed ?? (() => {});
    this.onHandlerError = opts.onHandlerError ?? (() => {});
    input.on("data", (chunk: Buffer | string) => this.feed(chunk));
    input.on("end", () => this.shutdown(RPC_ERRORS.closed, "对端关闭了连接"));
    input.on("error", (e: Error) => this.shutdown(RPC_ERRORS.closed, `连接出错：${e.message}`));
  }

  /** 注册一个宿主 → 引擎或引擎 → 宿主的请求处理器。 */
  on(method: string, handler: RpcHandler): void {
    this.handlers.set(method, handler);
  }

  /** 发请求并等应答；超时或对端报错都会以 `RpcError` 拒绝。 */
  request(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (this.closed) return Promise.reject(new RpcError(RPC_ERRORS.closed, "连接已经关闭"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(RPC_ERRORS.timeout, `${method} 在 ${timeoutMs}ms 内没有应答`));
      }, timeoutMs);
      // An outstanding call must deliver its timeout even when the transport is idle.
      this.pending.set(id, { resolve, reject, timer, method });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** 发通知，不等应答。 */
  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** 主动关闭：未完成的请求全部以「连接已关闭」拒绝。 */
  close(): void {
    this.shutdown(RPC_ERRORS.closed, "连接已经关闭");
    this.output.end?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private write(message: unknown): void {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private feed(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (line !== "") this.dispatchLine(line);
    }
  }

  private dispatchLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (e) {
      this.onMalformed(line, e as Error);
      return;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      this.onMalformed(line, new Error("不是 JSON 对象"));
      return;
    }
    const msg = value as Envelope;
    // 应答：有 id、没有 method
    if (msg.method === undefined && msg.id !== undefined) {
      this.settle(msg);
      return;
    }
    if (typeof msg.method !== "string") {
      this.onMalformed(line, new Error("既不是应答也不是请求：缺少 method"));
      return;
    }
    this.dispatchRequest(msg.method, msg.params, msg.id);
  }

  private settle(msg: Envelope): void {
    const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
    const entry = this.pending.get(id);
    if (!entry) return; // 迟到的应答（已经超时）：丢掉，不当作错误
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.error !== undefined) {
      const code = typeof msg.error.code === "number" ? msg.error.code : RPC_ERRORS.internal;
      entry.reject(new RpcError(code, String(msg.error.message ?? "对端报错"), msg.error.data));
      return;
    }
    entry.resolve(msg.result);
  }

  private dispatchRequest(method: string, params: unknown, id: unknown): void {
    const handler = this.handlers.get(method);
    const reply = (body: unknown) => {
      if (id !== undefined) this.write({ jsonrpc: "2.0", id: id as number | string, ...(body as object) });
    };
    if (!handler) {
      reply({ error: { code: RPC_ERRORS.methodNotFound, message: `没有注册 ${method}` } });
      return;
    }
    Promise.resolve()
      .then(() => handler(params))
      .then((result) => reply({ result: result ?? null }))
      .catch((e: unknown) => {
        const err = e instanceof Error ? e : new Error(String(e));
        this.onHandlerError(method, err);
        const code = e instanceof RpcError ? e.code : RPC_ERRORS.internal;
        reply({ error: { code, message: err.message, ...(err instanceof RpcError && err.data !== undefined ? { data: err.data } : {}) } });
      });
  }

  private shutdown(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new RpcError(code, `${entry.method}：${reason}`));
      this.pending.delete(id);
    }
  }
}
