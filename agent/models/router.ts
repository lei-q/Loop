/**
 * Model routing: each capability ("cap") maps to a provider + model + protocol + JSON mode +
 * price. Configured in Loop's 设置 → 用哪个模型, stored in ~/.loop/settings.json
 * (`LOOP_SETTINGS` overrides the path). The file is re-read when it changes, so a new key or
 * model applies to the next call without restarting.
 *
 *   { "providers": { "<id>": { "name", "baseUrl", "apiKey", "auth"? } },
 *     "models":    { "<cap>": { "provider", "model", "protocol": "openai"|"anthropic",
 *                               "json": "object"|"schema"|"none", "price": { input, cachedInput, output } } } }
 *
 * json: how the provider is asked for JSON — response_format json_object (default),
 * json_schema (steadier where supported) or nothing (the prompt still spells out the format).
 * price: CNY per 1M tokens, for the ledger.
 *
 * Tests and old setups can still pass environment-style variables (LOOP_MODEL_<CAP>=p:m,
 * LOOP_PROVIDER_/KEY_/PROTOCOL_/JSON_<NAME>, LOOP_PRICE_<MODEL>, ANTHROPIC_*), converted by fromEnv.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { sdkAttempts } from "./lens";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { catalogEntry, normalizeModelId } from "./thinking";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isTemperatureRejection, learnTemperatureRejected, rejectsTemperatureSetting, stripTemperature } from "./temperature";

/** Loop's app id on the Callfans platform (source of its gateway calls). */
export const LOOP_APP_ID = "loop";

export type Cap = "locate" | "triage" | "extract" | "reply" | "caption" | "classify_sensitive" | "summary" | "chat" | "phone" | "explore" | "sma_text";
export type Protocol = "openai" | "anthropic";
export type JsonMode = "schema" | "object" | "none";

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
  protocol: Protocol;
  json: JsonMode;
  /** Only set on a connection covered by the phone's sharing consent. */
  screenshots?: boolean;
  /** What Loop learned about this model's thinking by asking it (thinking.ts): "" = nothing yet. */
  thinking?: string;
  /** 已知或显式配置的上下文窗口，单位为 token。 */
  contextWindow?: number;
}

export interface ProviderCfg {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  /** "bearer": Anthropic protocol with Authorization: Bearer (relays); default x-api-key. */
  auth?: string;
  /** Loop 官方 with a Loop 账号: the app id sent as `X-OneCloud-App`, so the account center shows usage by source (it does not change billing). */
  appId?: string;
}
export interface RouteCfg {
  provider: string;
  model: string;
  protocol?: string;
  json?: string;
  price?: Partial<Price>;
  thinking?: string;
  /** 网关明确给出的上下文窗口，单位为 token。 */
  contextWindow?: number;
}
interface ManagedPhoneModel {
  providerId: string;
  model: string;
  confirmedBaseUrl: string;
  screenshots: boolean;
  acknowledgedAt: string;
}
export interface ModelSettings {
  providers: Record<string, ProviderCfg>;
  models: Partial<Record<string, RouteCfg>>;
  phoneEngineConsent?: ManagedPhoneModel & { protocol: string };
  phoneEngineManagedModel?: ManagedPhoneModel;
  /** Which loop runs the 对话: "pi" (pi-agent-core, harness.ts; the default) or "ai-sdk" (the old one). */
  harness?: string;
}

const DEFAULT_ROUTES: Record<Exclude<Cap, "explore">, string> = {
  locate: "qwen:qwen-vl-max",
  triage: "qwen:qwen-vl-max",
  extract: "qwen:qwen-vl-max",
  reply: "deepseek:deepseek-chat",
  sma_text: "deepseek:deepseek-chat",
  classify_sensitive: "deepseek:deepseek-chat",
  caption: "anthropic:claude-sonnet-5-5",
  summary: "anthropic:claude-sonnet-5-5",
  chat: "anthropic:claude-sonnet-5-5",
  phone: "anthropic:claude-opus-5-5",
};

export const LOCAL_MODEL_URL = "http://127.0.0.1:8080/v1";
const DEFAULT_BASE: Record<string, string> = {
  loop_local_llamacpp: LOCAL_MODEL_URL,
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  deepseek: "https://api.deepseek.com/v1",
  ark: "https://ark.cn-beijing.volces.com/api/v3",
};

/** Rough list prices (CNY / 1M tokens) for routes without a price. */
const DEFAULT_PRICES: Record<string, Price> = {
  "qwen-vl-max": { input: 3, cachedInput: 0.6, output: 9 },
  "qwen-vl-plus": { input: 1.5, cachedInput: 0.3, output: 4.5 },
  "deepseek-chat": { input: 2, cachedInput: 0.5, output: 8 },
  // Loop 官方: what the platform charges (list × 7.2 × platform discount 0.9).
  "claude-sonnet-5-5": { input: 12.96, cachedInput: 0.648, output: 64.8 },
  "claude-opus-5-5": { input: 25.92, cachedInput: 1.296, output: 129.6 },
};

const ZERO: Price = { input: 0, cachedInput: 0, output: 0 };

export const MAX_CONTEXT_WINDOW = 1_000_000;

// 网关可能把同一模型映射到不同协议。只采信目录中的确切型号，不按前缀推断大窗口。
function contextWindowFor(r: RouteCfg, protocol: Protocol): number | undefined {
  const id = normalizeModelId(r.model);
  const entry = catalogEntry(id.startsWith("claude-") ? "anthropic" : protocol, id);
  const limit = entry?.id === id ? entry.contextWindow : undefined;
  const configured = r.contextWindow;
  if (configured && Number.isSafeInteger(configured) && configured > 0) {
    return Math.min(MAX_CONTEXT_WINDOW, limit ?? MAX_CONTEXT_WINDOW, configured);
  }
  return limit ? Math.min(MAX_CONTEXT_WINDOW, limit) : undefined;
}

const envKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
type Env = Record<string, string | undefined>;

/** Old environment variables → settings. */
export function fromEnv(env: Env): ModelSettings {
  const providers: Record<string, ProviderCfg> = {};
  const models: Record<string, RouteCfg> = {};
  for (const k of Object.keys(env)) {
    const m = /^LOOP_(?:KEY|PROVIDER|PROTOCOL|JSON)_(.+)$/.exec(k);
    if (!m) continue;
    const id = m[1].toLowerCase();
    const up = envKey(id);
    providers[id] = { name: id, baseUrl: env[`LOOP_PROVIDER_${up}`] ?? DEFAULT_BASE[id], apiKey: env[`LOOP_KEY_${up}`] };
  }
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
    providers.anthropic = { name: "Claude", baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN, auth: env.ANTHROPIC_API_KEY ? undefined : "bearer" };
  }
  for (const cap of [...Object.keys(DEFAULT_ROUTES), "explore"]) {
    const spec = env[`LOOP_MODEL_${envKey(cap)}`];
    if (!spec) continue;
    const i = spec.indexOf(":");
    const provider = i > 0 ? spec.slice(0, i) : "";
    const model = i > 0 ? spec.slice(i + 1) : spec;
    const up = envKey(provider);
    const p = env[`LOOP_PRICE_${envKey(model)}`]?.split(",").map(Number);
    models[cap] = {
      provider,
      model,
      protocol: provider === "anthropic" || env[`LOOP_PROTOCOL_${up}`] === "anthropic" ? "anthropic" : "openai",
      json: env[`LOOP_JSON_${up}`],
      price: p && p.length === 3 && p.every(Number.isFinite) ? { input: p[0], cachedInput: p[1], output: p[2] } : undefined,
    };
  }
  // Default routes still need their built-in providers' addresses.
  for (const [id, baseUrl] of Object.entries(DEFAULT_BASE)) providers[id] ??= { name: id, baseUrl };
  return { providers, models };
}

/** Headers every model call to this provider carries. */
export function sourceHeaders(p?: ProviderCfg): Record<string, string> | undefined {
  return p?.appId && /^[a-z0-9-]{1,64}$/.test(p.appId) ? { "X-OneCloud-App": p.appId } : undefined;
}

export function settingsPath(env: Env = process.env): string {
  return env.LOOP_SETTINGS || join(homedir(), ".loop", "settings.json");
}

/** Reads the settings file again whenever it changes; falls back to the environment. */
function fileSource(path: string, env: Env): () => ModelSettings {
  let mtime = -1;
  let cached: ModelSettings | null = null;
  return () => {
    let m: number;
    try {
      m = statSync(path).mtimeMs;
    } catch {
      return (cached = cached ?? fromEnv(env));
    }
    if (m !== mtime || !cached) {
      try {
        const j = JSON.parse(readFileSync(path, "utf8"));
        cached = {
          providers: j.providers ?? {}, models: j.models ?? {}, harness: typeof j.harness === "string" ? j.harness : undefined,
          phoneEngineConsent: j.phoneEngineConsent,
          // 旧版已关闭的实验配置不是原手机模型的授权，不能阻止原模型继续使用。
          phoneEngineManagedModel: j.experimentalPhoneEngine === false ? undefined : j.phoneEngineManagedModel,
        };
        mtime = m;
      } catch (e) {
        console.error(`[loop-agent] cannot read ${path}: ${e instanceof Error ? e.message : e}`);
        cached = cached ?? fromEnv(env);
      }
    }
    return cached;
  };
}

/**
 * The AI SDK sends `tool_choice: "auto"` whenever a request has tools. That is what an
 * OpenAI-style API does when the field is missing, but some gateways (LiteLLM in front of
 * newer / reasoning models) reject the field outright — "UnsupportedParamsError: openai does
 * not support parameters: ['tool_choice']" — so chat failed on those models. Leave out the
 * default; a real choice ("required", a named tool) is still sent.
 */
export function stripAutoToolChoice(body: unknown): unknown {
  if (typeof body !== "string" || !body.includes("tool_choice")) return body;
  try {
    const j = JSON.parse(body);
    if (j && typeof j === "object" && j.tool_choice === "auto") {
      delete j.tool_choice;
      return JSON.stringify(j);
    }
  } catch {
    /* not JSON: send as is */
  }
  return body;
}

/**
 * The fetch the AI SDK providers use: leaves out what a model would refuse. A default
 * `tool_choice` is always left out when `autoToolChoice` is off (OpenAI-style gateways). The
 * temperature is left out for a model that has said it takes only its default; and when one says
 * so now (400), it is remembered and the request is sent again without it.
 */
function adaptedFetch(route: { provider: string; model: string }, dropAutoToolChoice: boolean): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (route.provider === "loop_local_llamacpp") init = { ...init, redirect: "error" };
    if (!init || !init.body) return fetch(input, init);
    let body = init.body;
    if (dropAutoToolChoice) body = stripAutoToolChoice(body) as BodyInit;
    if (rejectsTemperatureSetting(route)) body = stripTemperature(body) as BodyInit;
    const attempts = sdkAttempts.getStore();
    const send = (body: BodyInit) => attempts
      ? attempts.send(dropAutoToolChoice ? "openai-completions" : "anthropic-messages", fetch, input, { ...init, body })
      : fetch(input, { ...init, body });
    const res = await send(body);
    if (res.status !== 400 || typeof body !== "string" || !body.includes("temperature")) return res;
    if (!isTemperatureRejection(await res.clone().text().catch(() => ""))) return res;
    learnTemperatureRejected(route);
    return send(stripTemperature(body) as BodyInit);
  }) as typeof fetch;
}

const isSettings = (x: any): x is ModelSettings => x && typeof x === "object" && ("providers" in x || "models" in x);

/** Match the host's confirmation address, including providers entered as a full chat endpoint. */
function phoneBaseURL(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return undefined;
    if (url.username || url.password || /[?#]/.test(url.href)) return undefined;
    return url.href.replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export class Router {
  private src: () => ModelSettings;

  /** No argument: the settings file. A settings object, a function returning one, or env-style variables (tests). */
  constructor(src?: Env | ModelSettings | (() => ModelSettings)) {
    if (src === undefined) this.src = fileSource(settingsPath(), process.env);
    else if (typeof src === "function") this.src = src;
    else if (isSettings(src)) {
      const s = { ...src, providers: src.providers ?? {}, models: src.models ?? {} };
      this.src = () => s;
    } else {
      const s = fromEnv(src as Env);
      this.src = () => s;
    }
  }

  private cfg(cap: Cap, s = this.src()): { r: RouteCfg; p: ProviderCfg | undefined } {
    // `explore` is a legacy name, not a second phone model. Keep locate's built-in
    // default for installations that have never selected a phone model.
    if (cap === "explore") cap = "phone";
    const phone = s.models.phone ?? s.models.explore;
    let r = cap === "phone" ? phone : s.models[cap];
    if (cap === "sma_text") r ??= s.models.reply ?? s.models.chat;
    if (cap === "locate") r ??= phone;
    // 判断卡住原因 sees the same screens as 看屏幕: use its model unless set on its own.
    if (!r && cap === "triage") r = s.models.locate;
    if (!r) {
      const spec = DEFAULT_ROUTES[cap];
      const i = spec.indexOf(":");
      r = { provider: spec.slice(0, i), model: spec.slice(i + 1) };
    }
    if (!r.provider || !r.model) throw new Error(`bad model setting for ${cap}: ${r.provider}:${r.model} (want provider and model)`);
    return { r, p: s.providers[r.provider] };
  }

  route(cap: Cap): Route {
    return this.routeFor(this.cfg(cap).r);
  }

  private routeFor(r: RouteCfg): Route {
    const given = r.price && [r.price.input, r.price.cachedInput, r.price.output].some((n) => Number(n) > 0);
    const price: Price = given
      ? { input: Number(r.price!.input) || 0, cachedInput: Number(r.price!.cachedInput) || 0, output: Number(r.price!.output) || 0 }
      : DEFAULT_PRICES[r.model] ?? ZERO;
    const protocol: Protocol = r.protocol === "anthropic" || (!r.protocol && r.provider === "anthropic") ? "anthropic" : "openai";
    const json: JsonMode = r.json === "schema" || r.json === "none" ? r.json : "object";
    // Only when something was learned: an unset route looks as it always did.
    const learned = typeof r.thinking === "string" && r.thinking ? { thinking: r.thinking } : {};
    const contextWindow = contextWindowFor(r, protocol);
    return { provider: r.provider, model: r.model, price, protocol, json, ...(contextWindow ? { contextWindow } : {}), ...learned };
  }

  /** The 对话 loop: `LOOP_HARNESS` wins, then settings.json `harness`; pi unless one says "ai-sdk". */
  harness(env: Env = process.env): "pi" | "ai-sdk" {
    const h = env.LOOP_HARNESS || this.src().harness;
    return h === "ai-sdk" ? "ai-sdk" : "pi";
  }

  price(model: string): Price {
    return DEFAULT_PRICES[model] ?? ZERO;
  }

  /** Whether the provider for this cap has a key and an address, so the caller can fail fast. */
  configured(cap: Cap): boolean {
    const { r, p } = this.cfg(cap);
    if (r.provider === "stub") return true;
    if (r.provider === "loop_local_llamacpp") return p?.baseUrl?.replace(/\/+$/, "") === LOCAL_MODEL_URL && this.routeFor(r).protocol === "openai";
    if (!p?.apiKey) return false;
    return !!this.baseURL(cap) || this.route(cap).protocol === "anthropic";
  }

  protocol(cap: Cap): Protocol {
    return this.route(cap).protocol;
  }

  jsonMode(cap: Cap): JsonMode {
    return this.route(cap).json;
  }

  baseURL(cap: Cap): string | undefined {
    const { r, p } = this.cfg(cap);
    return p?.baseUrl || DEFAULT_BASE[r.provider] || undefined;
  }

  /** What `routes` reports: never includes keys. */
  describe(cap: Cap) {
    return { ...this.route(cap), configured: this.configured(cap), baseURL: this.baseURL(cap) ?? null };
  }

  /**
   * Extra headers for this capability's provider. Calls to Loop 官方 (the Callfans gateway) say
   * they come from Loop, so the account center can show usage by app (`X-OneCloud-App`; it
   * doesn't change what is charged): the app id the Loop 账号 stamped on the provider, else
   * `loop` (a key typed in by hand).
   */
  headers(cap: Cap): Record<string, string> | undefined {
    const { r, p } = this.cfg(cap);
    return this.headersFor(r, p);
  }

  private headersFor(r: RouteCfg, p?: ProviderCfg): Record<string, string> | undefined {
    const stamped = sourceHeaders(p);
    if (stamped) return stamped;
    let host = "";
    try {
      host = new URL(p?.baseUrl || DEFAULT_BASE[r.provider] || "").hostname;
    } catch {}
    return r.provider === "loop" || host === "callfansai.com" || host.endsWith(".callfansai.com") ? { "X-OneCloud-App": LOOP_APP_ID } : undefined;
  }

  /** Everything a model client needs for this capability (pi-models.ts builds its own from it). */
  connection(cap: Cap): { route: Route; apiKey?: string; auth?: string; baseURL?: string; headers?: Record<string, string> } {
    // Pin target, consent and credentials to one settings read, even during hot reload.
    const s = this.src();
    const { r, p } = this.cfg(cap, s);
    const route = this.routeFor(r);
    let baseURL = p?.baseUrl || DEFAULT_BASE[r.provider] || undefined;
    if (r.provider === "loop_local_llamacpp" && (baseURL?.replace(/\/+$/, "") !== LOCAL_MODEL_URL || route.protocol !== "openai")) {
      throw new Error("本机 llama.cpp 地址或协议不匹配");
    }
    const consent = s.phoneEngineConsent ?? s.phoneEngineManagedModel;
    const followsPhone = cap === "phone" || cap === "explore" || (cap === "locate" && !s.models.locate);
    if (followsPhone && consent != null) {
      const protocol = s.phoneEngineConsent != null ? s.phoneEngineConsent.protocol : "openai";
      baseURL = phoneBaseURL(baseURL);
      if (!baseURL || baseURL !== phoneBaseURL(consent.confirmedBaseUrl) || consent.providerId !== route.provider ||
          consent.model !== route.model || protocol !== route.protocol || (r.protocol && r.protocol !== protocol) ||
          typeof consent.screenshots !== "boolean" || typeof consent.acknowledgedAt !== "string" || !consent.acknowledgedAt.trim()) {
        throw new Error("手机操作的模型或接口与授权不符，请在设置中重新确认数据共享选项");
      }
      route.screenshots = consent.screenshots;
    }
    // Some OpenAI-compatible clients require a nonempty field even for local servers.
    const apiKey = r.provider === "loop_local_llamacpp" ? p?.apiKey || "local" : p?.apiKey;
    return { route, apiKey, auth: p?.auth, baseURL, headers: this.headersFor(r, p) };
  }

  model(cap: Cap): { model: LanguageModel; route: Route } {
    const { route, baseURL, headers, ...p } = this.connection(cap);
    if (route.protocol === "anthropic") {
      const bearer = p?.auth === "bearer";
      const a = createAnthropic({
        apiKey: bearer ? undefined : p?.apiKey,
        authToken: bearer ? p?.apiKey : undefined,
        // The SDK expects the base to include /v1.
        baseURL: baseURL ? `${baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1` : undefined,
        headers,
        fetch: adaptedFetch(route, false),
      });
      return { model: a(route.model), route };
    }
    if (!baseURL) throw new Error(`「${route.provider}」没有接口地址（设置 → 用哪个模型）`);
    const o = createOpenAICompatible({
      name: route.provider,
      baseURL: baseURL.replace(/\/+$/, ""),
      apiKey: p?.apiKey,
      headers,
      supportsStructuredOutputs: route.json === "schema",
      includeUsage: true,
      fetch: adaptedFetch(route, true),
    });
    return { model: o(route.model), route };
  }
}

export function requirePhoneModel(router: Router) {
  if (!router.configured("phone")) throw new Error("手机操作用的模型还没配置（设置 → 用哪个模型 → 手机操作）");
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
