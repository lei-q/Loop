/**
 * Loop's model settings (router.ts) as pi models: the 对话 runs on pi-agent-core (harness.ts),
 * which talks to providers through pi-ai. Same providers, keys, addresses and headers as the
 * AI SDK path; prices stay in CNY on our side (router.cost), so pi's own cost is zero.
 */
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Cap, Route, Router } from "./router";

export interface PiRoute {
  model: Model<Api>;
  /** The wire protocol's stream functions. */
  api: ProviderStreams;
  /** undefined when the key travels in a header (Anthropic relays that want Bearer). */
  apiKey?: string;
  /** Headers sent with each request (pi checks these, not the model's, for auth). */
  headers?: Record<string, string>;
  route: Route;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let anthropic: ProviderStreams | undefined;
let openai: ProviderStreams | undefined;

export function piRoute(router: Router, cap: Cap, maxTokens = 4000): PiRoute {
  const c = router.connection(cap);
  const headers: Record<string, string> = { ...(c.headers ?? {}) };
  const r = c.route;
  if (r.protocol === "anthropic") {
    let apiKey = c.apiKey;
    let auth: Record<string, string> | undefined;
    if (c.auth === "bearer" && apiKey) {
      auth = { Authorization: `Bearer ${apiKey}` };
      apiKey = undefined;
    }
    // The Anthropic SDK adds /v1 itself.
    const baseUrl = (c.baseURL || "https://api.anthropic.com").replace(/\/+$/, "").replace(/\/v1$/, "");
    const model: Model<"anthropic-messages"> = {
      id: r.model, name: r.model, api: "anthropic-messages", provider: r.provider, baseUrl,
      reasoning: false, input: ["text", "image"], cost: ZERO_COST, contextWindow: r.contextWindow ?? 200_000, maxTokens, headers,
    };
    return { model: model as Model<Api>, api: (anthropic ??= anthropicMessagesApi()), apiKey, headers: auth, route: r };
  }
  if (!c.baseURL) throw new Error(`「${r.provider}」没有接口地址（设置 → 用哪个模型）`);
  const official = /(^|\.)api\.openai\.com$/.test(hostOf(c.baseURL));
  const model: Model<"openai-completions"> = {
    id: r.model, name: r.model, api: "openai-completions", provider: r.provider, baseUrl: c.baseURL.replace(/\/+$/, ""),
    reasoning: false, input: ["text", "image"], cost: ZERO_COST, contextWindow: r.contextWindow ?? 128_000, maxTokens, headers,
    // Gateways and Chinese providers in front of many models: the plain, widely accepted fields.
    compat: official ? undefined : { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStrictMode: false, maxTokensField: "max_tokens" },
  };
  return { model: model as Model<Api>, api: (openai ??= openAICompletionsApi()), apiKey: c.apiKey, route: r };
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
}
