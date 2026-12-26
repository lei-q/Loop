import { parseRetryAfterMs, QUOTA_EXHAUSTED } from "../../shared/model-retry";

/** A provider failure worth trying again: 5xx, 429, network trouble. */
export function isTransient(e: any): boolean {
  if (e?.final) return false;
  const status: number | undefined = e?.statusCode ?? e?.lastError?.statusCode ?? e?.cause?.statusCode;
  const msg = String(e?.message ?? e);
  if (QUOTA_EXHAUSTED.test(msg)) return false;
  return (status !== undefined && (status >= 500 || status === 429)) || /temporarily unavailable|ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(msg);
}

/** Retry transient provider failures (5xx, 429, network) with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseMs = 1500, signal?: AbortSignal): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      if (!isTransient(e) || i === attempts - 1) throw e;
      const header = e?.responseHeaders?.["retry-after"] ?? e?.headers?.get?.("retry-after");
      const advised = parseRetryAfterMs(header ? "Retry-After: " + header : String(e?.message ?? e));
      if (advised !== undefined && advised > 30_000) throw e;
      const wait = Math.max(advised ?? 0, baseMs * 2 ** i);
      console.error(`[loop-agent] transient error (${e?.statusCode ?? String(e?.message ?? e).slice(0, 60)}), retry ${i + 1} in ${wait}ms`);
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", stop);
          resolve();
        }, wait);
        function stop() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener("abort", stop, { once: true });
      });
    }
  }
  throw last;
}

/**
 * A provider's error, said so the user can act on it. The raw text stays for the log; what the
 * user reads should say what happened and what to do, not be a JSON dump.
 */
export function explainError(message: string): string {
  // The gateway has put every line for this model on cooldown after a run of failures (LiteLLM).
  if (/No deployments available|Try again in \d+ seconds|cooldown/i.test(message)) {
    const wait = message.match(/Try again in (\d+) seconds/i)?.[1];
    return `这个模型暂时没有可用的线路${wait ? `（约 ${Math.ceil(Number(wait) / 60)} 分钟后自动恢复）` : ""}：稍后再试，或在设置里给这项能力换一个模型`;
  }
  // A schema check that failed on the model's answer, shown as the raw issue list.
  if (/^\s*\[\s*\{[\s\S]*"code"\s*:\s*"invalid_type"/.test(message)) return "模型这次回得不符合要求，换个说法或稍后再试一次";
  return message;
}
