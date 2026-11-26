/** A provider failure worth trying again: 5xx, 429, network trouble. */
export function isTransient(e: any): boolean {
  if (e?.final) return false;
  const status: number | undefined = e?.statusCode ?? e?.lastError?.statusCode ?? e?.cause?.statusCode;
  const msg = String(e?.message ?? e);
  return (status !== undefined && (status >= 500 || status === 429)) || /temporarily unavailable|ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(msg);
}

/** Retry transient provider failures (5xx, 429, network) with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseMs = 1500): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      if (!isTransient(e) || i === attempts - 1) throw e;
      const wait = baseMs * 2 ** i;
      console.error(`[loop-agent] transient error (${e?.statusCode ?? String(e?.message ?? e).slice(0, 60)}), retry ${i + 1} in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw last;
}
