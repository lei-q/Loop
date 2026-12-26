/**
 * Calls from this process back into Loop, on the same stdio pipe: a request with a string id
 * ("h1", "h2", …) goes out on stdout, and Loop's answer comes back on stdin with that id.
 * Loop answers `tool` (the 对话 model's tools: accounts, phones, persona, memory).
 */
type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

let write: (line: string) => void = (line) => { process.stdout.write(line + "\n"); };
const waiting = new Map<string, Waiter>();
let next = 1;

/** Where requests go (tests replace it). */
export function setHostWriter(f: (line: string) => void) {
  write = f;
}

export function callHost(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
  const id = `h${next++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(Object.assign(new Error(`Loop 没有回应 ${method}`), { outcomeUnknown: true }));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

/** A line from Loop that answers one of our calls; true when it was one. */
export function takeHostReply(msg: any): boolean {
  if (!msg || typeof msg.id !== "string" || msg.method !== undefined) return false;
  const w = waiting.get(msg.id);
  if (!w) return false;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  if (msg.error) w.reject(new Error(msg.error.message ?? "Loop 出错了"));
  else w.resolve(msg.result);
  return true;
}

/** Tell Loop something without waiting for an answer (no id): e.g. streamed 对话 text. */
export function notifyHost(method: string, params: unknown) {
  write(JSON.stringify({ jsonrpc: "2.0", method, params }));
}
