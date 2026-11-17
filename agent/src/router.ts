/**
 * Model routing: each capability ("cap") maps to a provider + model + price.
 * Configured by environment (W1) and later by the settings page via `configure`.
 *
 *   LOOP_MODEL_LOCATE   = "qwen:qwen-vl-max"          (provider:model)
 *   LOOP_PROVIDER_QWEN  = "https://dashscope.aliyuncs.com/compatible-mode/v1"
 *   LOOP_KEY_QWEN       = "sk-..."
 *   ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL for the "anthropic" provider.
 *
 * Any OpenAI-compatible endpoint works (DashScope / Volcengine Ark / DeepSeek ...).
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

export type Cap = "locate" | "extract" | "reply" | "caption" | "classify_sensitive" | "summary" | "chat" | "explore";

/** Price in CNY per million tokens. */
export interface Price {
  input: number;
  cachedInput: number;
  output: number;
}

export interface Route {
  provider: string;
  model: string;
  price: Price;
}

const DEFAULT_ROUTES: Record<Cap, string> = {
  locate: "qwen:qwen-vl-max",
  extract: "qwen:qwen-vl-max",
  reply: "deepseek:deepseek-chat",
  classify_sensitive: "deepseek:deepseek-chat",
  caption: "anthropic:claude-sonnet-5-5",
  summary: "anthropic:claude-sonnet-5-5",
  chat: "anthropic:claude-sonnet-5-5",
  explore: "anthropic:claude-opus-5-5",
};

const DEFAULT_BASE: Record<string, string> = {
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  deepseek: "https://api.deepseek.com/v1",
  ark: "https://ark.cn-beijing.volces.com/api/v3",
};

/**
 * Rough list prices (CNY / 1M tokens) used for the ledger until real bills are reconciled.
 * Override per model with LOOP_PRICE_<MODEL> = "input,cachedInput,output".
 */
const DEFAULT_PRICES: Record<string, Price> = {
  "qwen-vl-max": { input: 3, cachedInput: 0.6, output: 9 },
  "qwen-vl-plus": { input: 1.5, cachedInput: 0.3, output: 4.5 },
  "deepseek-chat": { input: 2, cachedInput: 0.5, output: 8 },
  "claude-sonnet-5-5": { input: 22, cachedInput: 2.2, output: 108 },
  "claude-opus-5-5": { input: 36, cachedInput: 3.6, output: 180 },
};

const envKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");

export class Router {
  constructor(private env: Record<string, string | undefined> = process.env) {}

  route(cap: Cap): Route {
    const spec = this.env[`LOOP_MODEL_${envKey(cap)}`] ?? DEFAULT_ROUTES[cap];
    const i = spec.indexOf(":");
    if (i <= 0) throw new Error(`bad model spec for ${cap}: ${spec} (want provider:model)`);
    const provider = spec.slice(0, i);
    const model = spec.slice(i + 1);
    return { provider, model, price: this.price(model) };
  }

  price(model: string): Price {
    const o = this.env[`LOOP_PRICE_${envKey(model)}`];
    if (o) {
      const [input, cachedInput, output] = o.split(",").map(Number);
      if ([input, cachedInput, output].every((n) => Number.isFinite(n))) return { input, cachedInput, output };
    }
    return DEFAULT_PRICES[model] ?? { input: 0, cachedInput: 0, output: 0 };
  }

  /** Whether the provider for this cap has credentials, so the caller can fail fast. */
  configured(cap: Cap): boolean {
    const { provider } = this.route(cap);
    if (provider === "stub") return true;
    if (provider === "anthropic") return !!(this.env.ANTHROPIC_API_KEY || this.env.ANTHROPIC_AUTH_TOKEN);
    return !!this.env[`LOOP_KEY_${envKey(provider)}`];
  }

  model(cap: Cap): { model: LanguageModel; route: Route } {
    const route = this.route(cap);
    if (route.provider === "anthropic") {
      const p = createAnthropic({
        apiKey: this.env.ANTHROPIC_API_KEY,
        authToken: this.env.ANTHROPIC_API_KEY ? undefined : this.env.ANTHROPIC_AUTH_TOKEN,
        baseURL: this.env.ANTHROPIC_BASE_URL ? `${this.env.ANTHROPIC_BASE_URL.replace(/\/$/, "")}/v1` : undefined,
      });
      return { model: p(route.model), route };
    }
    const key = envKey(route.provider);
    const baseURL = this.env[`LOOP_PROVIDER_${key}`] ?? DEFAULT_BASE[route.provider];
    if (!baseURL) throw new Error(`no base URL for provider ${route.provider} (set LOOP_PROVIDER_${key})`);
    const p = createOpenAICompatible({ name: route.provider, baseURL, apiKey: this.env[`LOOP_KEY_${key}`] });
    return { model: p(route.model), route };
  }
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export function cost(price: Price, u: Usage): number {
  const cached = u.cachedTokens ?? 0;
  const fresh = Math.max(0, (u.inputTokens ?? 0) - cached);
  return (fresh * price.input + cached * price.cachedInput + (u.outputTokens ?? 0) * price.output) / 1_000_000;
}
