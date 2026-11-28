/**
 * Some models only accept their default temperature: the Claude 5 family behind LiteLLM answers
 * 400 "claude-haiku-5-5 does not support temperature=0.5. Only temperature=1 is supported", and
 * OpenAI's reasoning models say much the same. Every call here sets one (0 for reading a screen,
 * 0.5 for chatting), so on such a model every call failed.
 *
 * Which models those are can't be known ahead of time (new ones come out, gateways differ), so:
 * the first time a model says no, remember it for this process and send the request again
 * without the field; after that it is left out from the start.
 */

const rejected = new Set<string>();

/** A model as the settings name it: the provider and the model id. */
export const modelKey = (r: { provider: string; model: string }) => `${r.provider}:${r.model}`;

/** Whether this model said it takes no temperature of ours. */
export const rejectsTemperatureSetting = (r: { provider: string; model: string }) => rejected.has(modelKey(r));

/** `t`, or nothing for a model that has said it takes only its default. */
export function temperatureFor(r: { provider: string; model: string }, t: number | undefined): number | undefined {
  return rejected.has(modelKey(r)) ? undefined : t;
}

export function learnTemperatureRejected(r: { provider: string; model: string }) {
  rejected.add(modelKey(r));
}

/** For tests. */
export function forgetTemperatureRejections() {
  rejected.clear();
}

/**
 * Does this error say the model won't take the temperature we sent? It has to be about
 * temperature and say it is unsupported / only the default is accepted (LiteLLM, Anthropic,
 * OpenAI each word it differently).
 */
export function isTemperatureRejection(e: unknown): boolean {
  const m = typeof e === "string" ? e : e instanceof Error ? e.message : String((e as any)?.message ?? e ?? "");
  if (!/temperature/i.test(m)) return false;
  return /does not support|not supported|unsupported|deprecated|only (the )?(default|temperature)|only .{0,24}is supported|must be (set to )?1\b/i.test(m);
}

/** A request body (JSON text) without its `temperature`; anything else comes back as it was. */
export function stripTemperature(body: unknown): unknown {
  if (typeof body !== "string" || !body.includes("temperature")) return body;
  try {
    const j = JSON.parse(body);
    if (j && typeof j === "object" && "temperature" in j) {
      delete j.temperature;
      return JSON.stringify(j);
    }
  } catch {
    /* not JSON: send as is */
  }
  return body;
}
