import { NoObjectGeneratedError } from "ai";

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

/**
 * The JSON a structured call answered, as text to parse. In JSON mode the SDK parses the answer
 * itself, and its `output` getter throws (NoOutputGeneratedError) when it got nothing it could
 * parse — a reply cut off for length, Markdown around it. Then the raw text is used instead;
 * only when there is no text at all is it an error, saying why.
 */
export function jsonText(res: any): string {
  let out: unknown;
  try {
    out = res?.output;
  } catch {
    out = undefined;
  }
  if (out !== undefined && out !== null) return JSON.stringify(out);
  const text = typeof res?.text === "string" ? res.text : "";
  if (text.trim()) return text;
  const why = res?.finishReason === "length" ? "（输出太长被截断）" : res?.finishReason ? `（${res.finishReason}）` : "";
  throw new Error(`模型这次没有返回内容${why}`);
}

/** What a call that should answer JSON came to: the text to parse, what it used, and why it stopped (`length` = cut off). */
export interface JsonAnswer {
  text: string;
  usage: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } };
  finishReason?: string;
}

/**
 * One model call that should answer JSON, as text to parse. The SDK throws when its own parse
 * fails (NoObjectGeneratedError, with the raw text) or has nothing (`output` throws): either
 * way the raw text is used, so a step isn't lost to a stray character or a cut-off answer.
 */
export async function jsonCall(run: () => Promise<any>): Promise<JsonAnswer> {
  try {
    const res = await run();
    return { text: jsonText(res), usage: res.usage ?? {}, finishReason: res.finishReason };
  } catch (e) {
    if (NoObjectGeneratedError.isInstance(e) && e.text) return { text: e.text, usage: e.usage ?? {}, finishReason: (e as any).finishReason };
    throw e;
  }
}
