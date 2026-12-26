/**
 * 对话的「思考」: which models can think, how to ask them, and what was learned by asking.
 *
 * What gateways actually do (measured with eval/thinking.ts, Nov 2026) decides the rules here:
 * - Anthropic protocol: Claude 4.6+ / 5 think adaptively; the text only comes back when streamed
 *   with `display: "summarized"` (pi's default). Some (claude-sonnet-5-5 behind our gateway)
 *   refuse a thinking request outright.
 * - OpenAI protocol behind a gateway: `reasoning_effort` is accepted; DeepSeek's own `thinking`
 *   field is refused by LiteLLM, so it is only used on api.deepseek.com (pi detects that itself).
 *   Several models think on every request whether asked or not (reasoning_content comes back).
 *
 * So a model's own catalog entry (pi's model catalog) and its name give a first guess, and what
 * happens when it is asked settles it: refused → "no"; thinking while not asked → "always";
 * thinking when asked → "yes". Loop keeps that in the settings (`Route.thinking`).
 */
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import { MOONSHOTAI_MODELS } from "@earendil-works/pi-ai/providers/moonshotai.models";

/** 浅 / 中 / 深 */
export type ThinkLevel = "low" | "medium" | "high";
export const THINK_LEVELS: ThinkLevel[] = ["low", "medium", "high"];
/** What Loop learned about a model by asking it: "" = nothing yet. */
export type Learned = "" | "yes" | "no" | "always";

export interface ThinkingCaps {
  /** "unknown": not in the catalog, not a name we know: the switch works, the first use tells. */
  support: "yes" | "no" | "unknown";
  /** Thinks on every request: switching off only hides it. */
  alwaysOn: boolean;
  /** 浅 / 中 / 深 make a difference for this model. */
  levels: boolean;
  model: string;
  protocol: string;
  /** Why it can't, in words for the user. */
  reason?: string;
}

/** The extra output room thinking gets, on top of the answer's own. */
export const THINK_EXTRA_TOKENS: Record<ThinkLevel, number> = { low: 2000, medium: 6000, high: 12000 };

type Entry = Model<Api>;
const flat = (...cats: unknown[]): Entry[] => cats.flatMap((c) => Object.values(c as Record<string, Entry>));
const ANTHROPIC = flat(ANTHROPIC_MODELS);
const OPENAI_STYLE = flat(DEEPSEEK_MODELS, OPENAI_MODELS, XAI_MODELS, ZAI_MODELS, MOONSHOTAI_MODELS);

/** A model id as a gateway may write it, down to the catalog's: no `vendor/` prefix, no date. */
export function normalizeModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
}

/** The catalog entry for a model (exact, then the longest catalog id it starts with). */
export function catalogEntry(protocol: string, model: string): Entry | null {
  const list = protocol === "anthropic" ? ANTHROPIC : OPENAI_STYLE;
  const id = normalizeModelId(model);
  const exact = list.find((m) => m.id.toLowerCase() === id);
  if (exact) return exact;
  let best: Entry | null = null;
  for (const m of list) {
    const c = m.id.toLowerCase();
    if (id.startsWith(`${c}-`) && (!best || c.length > best.id.length)) best = m;
  }
  return best;
}

/** Claude 4.6 and later think adaptively (no fixed budget). */
export function claudeAdaptive(model: string): boolean | null {
  const m = normalizeModelId(model).match(/claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 4 || (major === 4 && minor >= 6);
}

/** Thinking levels the model has, when known. */
function levelsOf(e: Entry | null): string[] | null {
  return e?.reasoning ? getSupportedThinkingLevels(e) : null;
}

export function thinkingCaps(route: { model: string; protocol: string; thinking?: string }): ThinkingCaps {
  const base = { model: route.model, protocol: route.protocol };
  const learned = (route.thinking ?? "") as Learned;
  if (learned === "no") {
    return { ...base, support: "no", alwaysOn: false, levels: false, reason: `试过了：当前对话模型 ${route.model} 拿不到思考内容。可以在「设置 → 用哪个模型 → 对话」里换一个。` };
  }
  const e = catalogEntry(route.protocol, route.model);
  const lv = levelsOf(e);
  // Distinct levels once clamped to what the model has: 浅 / 中 / 深 only mean something if ≥ 2.
  const levels = e?.reasoning ? new Set(THINK_LEVELS.map((l) => clampThinkingLevel(e, l))).size >= 2 : route.protocol === "anthropic" ? claudeAdaptive(route.model) !== null : true;
  const alwaysOn = learned === "always" || (!!lv && !lv.includes("off"));
  if (learned === "yes" || learned === "always" || e?.reasoning || (route.protocol === "anthropic" && claudeAdaptive(route.model) !== null)) {
    return { ...base, support: "yes", alwaysOn, levels };
  }
  if (e && !e.reasoning) {
    return { ...base, support: "no", alwaysOn: false, levels: false, reason: `当前对话模型 ${route.model} 不会思考。可以在「设置 → 用哪个模型 → 对话」里换一个会思考的。` };
  }
  return { ...base, support: "unknown", alwaysOn, levels };
}

/** The level actually sent: 浅 / 中 / 深 brought to one the model has. */
export function effectiveLevel(model: Entry, level: ThinkLevel): ThinkLevel {
  const l = clampThinkingLevel(model, level);
  return (THINK_LEVELS as string[]).includes(l) ? (l as ThinkLevel) : level;
}

/**
 * The pi model asked to think. `model` is the one Loop builds for this route (address, headers,
 * gateway compat); thinking adds what the catalog / name says about how this model thinks.
 * Not called when the switch is off: then the request stays exactly as it was.
 */
export function thinkingModel(model: Entry, protocol: string, modelId: string, level: ThinkLevel): Entry {
  const e = catalogEntry(protocol, modelId);
  const extra = THINK_EXTRA_TOKENS[level];
  if (protocol === "anthropic") {
    const adaptive = e?.compat ? (e.compat as any).forceAdaptiveThinking === true : claudeAdaptive(modelId) !== false;
    return {
      ...model,
      reasoning: true,
      maxTokens: model.maxTokens + extra,
      thinkingLevelMap: e?.thinkingLevelMap,
      // Not supportsMidConvoEffort: that path sends effort markers instead of a thinking request.
      compat: { ...(model.compat as object), forceAdaptiveThinking: adaptive, ...(e?.compat && (e.compat as any).supportsTemperature === false ? { supportsTemperature: false } : {}) },
    } as Entry;
  }
  return {
    ...model,
    reasoning: true,
    maxTokens: model.maxTokens + extra,
    thinkingLevelMap: e?.thinkingLevelMap,
    // The plain `reasoning_effort` every gateway we tried accepts; pi picks DeepSeek's own form on api.deepseek.com.
    compat: { ...(model.compat as object), supportsReasoningEffort: true },
  } as Entry;
}

// ---- learning by asking ---------------------------------------------------------------------

/** Turns in a row that asked (中 / 深), answered at length, and brought no thinking. */
const misses = new Map<string, number>();
const MISSES_TO_GIVE_UP = 3;

/**
 * What one turn tells about the model. `asked`: the level sent (null = switch off); `thought`:
 * thinking text came back; `refused`: the request was refused with thinking and went through
 * without it; `answerChars`: how long the answer was (a short reply may need no thinking).
 * Returns what to remember, or null when it changes nothing.
 */
export function learnFromTurn(key: string, was: Learned, t: { asked: ThinkLevel | null; thought: boolean; refused: boolean; answerChars: number }): Learned | null {
  if (t.refused) {
    misses.delete(key);
    return was === "no" ? null : "no";
  }
  if (t.thought) {
    misses.delete(key);
    const now: Learned = t.asked ? (was === "always" ? "always" : "yes") : "always";
    return now === was ? null : now;
  }
  if (t.asked && t.asked !== "low" && t.answerChars >= 200 && was !== "always") {
    const n = (misses.get(key) ?? 0) + 1;
    misses.set(key, n);
    if (n >= MISSES_TO_GIVE_UP) {
      misses.delete(key);
      return was === "no" ? null : "no";
    }
  }
  return null;
}

/** For tests. */
export function forgetThinkingMisses() {
  misses.clear();
}

export function rejectsThinking(error: unknown): boolean {
  const text = String(error instanceof Error ? error.message : error);
  return /thinking|reasoning(?:_effort)?|思考|推理/i.test(text) &&
    /unsupported|not supported|does not support|not allowed|unknown parameter|unrecognized|不支持|不可用|未知参数/i.test(text);
}

/** A provider's error that a request can be retried for: the request itself was refused (4xx). */
export function isRequestRefused(e: unknown): boolean {
  const any = e as any;
  const status: number | undefined = any?.statusCode ?? any?.status;
  if (status !== undefined) return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429;
  const m = e instanceof Error ? e.message : String(any?.message ?? e ?? "");
  return /\b(400|422)\b|invalid_request|bad ?request|unsupported/i.test(m) && !/\b(401|403|429)\b/.test(m);
}
