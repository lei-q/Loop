import { QUOTA_EXHAUSTED } from "../shared/model-errors.ts";
import type { ModelRole } from "../trajectory/events.ts";

/**
 * 模型错误分类与重试策略（P5，对照 Hermes 的 error_classifier / retry_utils）。
 *
 * - 分类只看报错文本与是否超时（适配层把服务商错误压成一句人话，拿不到 HTTP 状态码）。
 * - 超时、鉴权/计费、模型不存在、内容策略、上下文超限、额度用尽不重试（与既有「超时不重试」一致）。
 * - 限流 / 过载 / 5xx / 网络抖动可重试：抖动指数退避；报错里带 Retry-After 或「resets in …」时按它等。
 * - 角色差异：守卫判定不重试（超时要走「拿不准即放行」，不能拖）；学习/进化角色重试更多、退避更长。
 */

export type ModelErrorKind =
  | "rate_limit"
  | "overloaded"
  | "server_error"
  | "timeout"
  | "auth"
  | "billing"
  | "model_not_found"
  | "context_overflow"
  | "content_policy"
  | "quota"
  | "truncated"
  | "unknown";

export interface ErrorAdvice {
  kind: ModelErrorKind;
  retryable: boolean;
  /** 报错里给出的等待时间（毫秒）。 */
  retryAfterMs?: number;
}

export interface RetryPolicy {
  maxRetries: number;
  baseMs: number;
  capMs: number;
}

export interface RetryOptions {
  sleep?(ms: number): Promise<void>;
  random?(): number;
}

export const TRUNCATED = /输出被截断/;
/** 重试等待的上限：Retry-After 超过它也只等这么久，避免一次限流把任务挂住。 */
export const MAX_RETRY_AFTER_MS = 30_000;

export function retryPolicy(role: ModelRole): RetryPolicy {
  switch (role) {
    case "guard_judgment":
      return { maxRetries: 0, baseMs: 0, capMs: 0 };
    case "learning":
    case "evolution":
      return { maxRetries: 3, baseMs: 1000, capMs: 12_000 };
    default:
      return { maxRetries: 2, baseMs: 500, capMs: 6_000 };
  }
}

/** 解析报错里的等待时间：`Retry-After: 30` / `retry after 2s` / `try again in 6m0s` / `resets in 4hr 5min`。 */
export function parseRetryAfterMs(error: string): number | undefined {
  const text = error ?? "";
  const simple = /retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?/i.exec(text);
  if (simple) {
    const n = Number(simple[1]);
    if (Number.isFinite(n) && n >= 0) return simple[2]?.toLowerCase() === "ms" ? Math.round(n) : Math.round(n * 1000);
  }
  const phrased = /(?:resets?|try again|retry|available(?:\s+again)?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i.exec(text);
  if (phrased) {
    let totalMs = 0;
    for (const m of phrased[1]!.matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi)) {
      const v = Number(m[1]);
      const u = m[2]!.toLowerCase();
      const factor = u.startsWith("d") ? 86_400_000 : u.startsWith("h") ? 3_600_000 : u.startsWith("m") ? 60_000 : 1000;
      totalMs += v * factor;
    }
    if (totalMs > 0) return Math.round(totalMs);
  }
  return undefined;
}

/** 把一句模型报错分成类别，并给出是否该重试。 */
export function classifyModelError(error: string, opts: { timedOut?: boolean } = {}): ErrorAdvice {
  const text = error ?? "";
  if (opts.timedOut || /^超时|超时（|timed out|timeout/i.test(text)) return { kind: "timeout", retryable: false };
  if (TRUNCATED.test(text)) return { kind: "truncated", retryable: false };
  if (QUOTA_EXHAUSTED.test(text)) return { kind: "quota", retryable: false };
  const retryAfterMs = parseRetryAfterMs(text);
  const withWait = (kind: ModelErrorKind, retryable: boolean): ErrorAdvice => ({
    kind,
    retryable,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
  if (/\b429\b|rate[\s_-]?limit|too many requests|请求过于频繁|限流/i.test(text)) return withWait("rate_limit", true);
  if (/\b529\b|\b503\b|overloaded|服务繁忙|过载/i.test(text)) return withWait("overloaded", true);
  if (/\b50[024]\b|internal server error|bad gateway|gateway timeout|socket hang up|econnreset|econnrefused|fetch failed|network|连接被重置|网络/i.test(text)) {
    return withWait("server_error", true);
  }
  if (/context[\s_-]?length|maximum context|context[\s_-]?window|too many tokens|上下文.{0,6}(超|过长)|\b413\b|payload too large/i.test(text)) {
    return { kind: "context_overflow", retryable: false };
  }
  if (/content[\s_-]?filter|content[\s_-]?policy|safety|policy violation|内容.{0,4}(违规|审核)/i.test(text)) {
    return { kind: "content_policy", retryable: false };
  }
  if (/\b401\b|\b403\b|unauthorized|invalid api key|invalid_api_key|authentication|鉴权/i.test(text)) return { kind: "auth", retryable: false };
  if (/\b402\b|billing|payment required|余额|欠费|insufficient/i.test(text)) return { kind: "billing", retryable: false };
  if (/\b404\b|model[\s_-]?not[\s_-]?found|does not exist|不存在.{0,6}模型/i.test(text)) return { kind: "model_not_found", retryable: false };
  return { kind: "unknown", retryable: false };
}

/** 抖动指数退避：base * 2^attempt，乘以 0.5~1.0 的抖动；有 Retry-After 时按它等（上限 30 秒）。 */
export function retryDelayMs(
  attemptIndex: number,
  policy: RetryPolicy,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  const exp = Math.min(policy.capMs, policy.baseMs * 2 ** attemptIndex);
  return Math.round(exp * (0.5 + random() * 0.5));
}
