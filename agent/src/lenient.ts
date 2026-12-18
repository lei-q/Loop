/**
 * Model JSON, read leniently. Models (cheap ones especially) write `"reason": null` or leave a
 * field out where the schema wants a string; a finished step must not fail over a missing
 * explanation. A field that is null or missing takes its default; everything else is kept.
 */
export function withDefaults<T extends Record<string, unknown>>(defaults: T, raw: unknown): T & Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined) {
        if (!(k in defaults)) out[k] = v;
      } else out[k] = v;
    }
  }
  return out as T & Record<string, unknown>;
}

/** What a call that should answer JSON came to: the text to parse, what it used, and why it stopped (`length` = cut off). */
export interface JsonAnswer {
  text: string;
  usage: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } };
  finishReason?: string;
}
