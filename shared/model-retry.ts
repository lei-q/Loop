/** 对话重试、手机路由与离线失败归因共用的服务商错误识别。 */

/** 服务商报额度 / 余额用尽的措辞（国内外常见写法）；限流（429）不算：那是稍后能恢复的。 */
export const QUOTA_EXHAUSTED =
  /pool_empty|余额不足|欠费|insufficient[_ ]quota|exceeded your (current )?quota|budget has been exceeded|\b402\b|payment required|积分.{0,6}(不足|用尽|耗尽)/i;

/** 解析报错里的等待时间：`Retry-After: 30` / `retry after 2s` / `try again in 6m0s` / `resets in 4hr 5min`。 */
export function parseRetryAfterMs(error: string): number | undefined {
  const text = error ?? "";
  const simple = /retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?/i.exec(text);
  if (simple) {
    const n = Number(simple[1]);
    if (Number.isFinite(n) && n >= 0) return simple[2]?.toLowerCase() === "ms" ? Math.round(n) : Math.round(n * 1000);
  }
  const phrased =
    /(?:resets?|try again|retry|available(?:\s+again)?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i.exec(
      text,
    );
  if (phrased) {
    let totalMs = 0;
    for (const m of phrased[1]!.matchAll(
      /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi,
    )) {
      const v = Number(m[1]);
      const u = m[2]!.toLowerCase();
      const factor = u.startsWith("d") ? 86_400_000 : u.startsWith("h") ? 3_600_000 : u.startsWith("m") ? 60_000 : 1000;
      totalMs += v * factor;
    }
    if (totalMs > 0) return Math.round(totalMs);
  }
  return undefined;
}
