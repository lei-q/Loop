import { readFileSync } from "node:fs";
import type { ModelRole } from "./client.ts";

/**
 * SMA routes are carried through the same host handshake so the SMA bridge can
 * use the user's selected models. The phone engine never resolves these roles
 * itself, but it must accept and ignore them when validating the host payload.
 */
export type SmaModelRole = "sma_text" | "sma_vision" | "sma_image";

/**
 * 模型配置（第 10 问：模型与 API Key 由用户自己配置）。
 * 存放在本地配置文件 models.local.json（不进版本库）；API Key 只在内存里使用，不写入轨迹、日志或文档。
 *
 * 示例见 models.example.json。
 */
export interface EndpointConfig {
  json?: "schema" | "object" | "none";
  baseUrl: string;
  apiKey: string;
  /** 老配置默认使用 OpenAI Chat Completions。 */
  protocol?: "openai" | "anthropic";
  /** OpenAI 默认 bearer，Anthropic 默认 x-api-key。 */
  auth?: "bearer" | "x-api-key";
  /** 网关来源标记，对应 X-OneCloud-App。 */
  appId?: string;
}

export interface RoleConfig {
  endpoint: string;
  model: string;
  /** 模型能否看图；为 false 时不发截图。 */
  vision: boolean;
  /** 正文输出上限。 */
  maxTokens: number;
  /**
   * 思考额度：会先「思考」的模型，思考也占输出上限。单独给一份，请求上限 = maxTokens + thinkingBudget，
   * 这样调大思考不会挤掉正文，也不用靠截断后翻倍重试来碰运气。默认 0（不额外给）。
   */
  thinkingBudget: number;
  timeoutMs: number;
  /** 每百万 token 单价（美元），用于记账；不填为 0。 */
  price?: { input: number; output: number };
}

export interface ModelsConfig {
  /**
   * 数据外发的知情同意（方案第 16 节开头）：画面会发给用户选择的服务商，其中可能有第三方信息。
   * 没有明确同意时不发任何画面。
   */
  consent: { screenshots: boolean; uiTree: boolean; acknowledgedAt: string };
  endpoints: Record<string, EndpointConfig>;
  /** 按角色配置；没配的角色使用 default。 */
  roles: Partial<Record<ModelRole | SmaModelRole | "default", RoleConfig>>;
}

export class ModelConfigError extends Error {}

const ROLES: readonly (ModelRole | SmaModelRole | "default")[] = ["default", "execution_decision", "advisor", "fallback", "page_recognition", "guard_judgment", "learning", "judging", "evolution", "sma_text", "sma_vision", "sma_image"];

/** 校验配置；任何问题都抛 ModelConfigError，消息里不包含 API Key。 */
export function parseModelsConfig(raw: unknown): ModelsConfig {
  const o = obj(raw, "配置");
  const consent = obj(o["consent"], "consent（数据外发同意）");
  if (typeof consent["screenshots"] !== "boolean" || typeof consent["uiTree"] !== "boolean") throw new ModelConfigError("consent.screenshots 与 consent.uiTree 必须明确填写 true 或 false");
  if (typeof consent["acknowledgedAt"] !== "string" || consent["acknowledgedAt"] === "") throw new ModelConfigError("consent.acknowledgedAt 必须填写确认日期");

  const endpoints: Record<string, EndpointConfig> = {};
  for (const [name, v] of Object.entries(obj(o["endpoints"], "endpoints"))) {
    const e = obj(v, `endpoints.${name}`);
    const baseUrl = str(e["baseUrl"], `endpoints.${name}.baseUrl`);
    if (!/^https?:\/\//.test(baseUrl)) throw new ModelConfigError(`endpoints.${name}.baseUrl 必须是 http(s) 地址`);
    const apiKey = str(e["apiKey"], `endpoints.${name}.apiKey`);
    const { protocol = "openai", auth = protocol === "anthropic" ? "x-api-key" : "bearer" } = e;
    if (protocol !== "openai" && protocol !== "anthropic") throw new ModelConfigError(`endpoints.${name}.protocol 必须是 openai 或 anthropic`);
    if (auth !== "bearer" && auth !== "x-api-key") throw new ModelConfigError(`endpoints.${name}.auth 必须是 bearer 或 x-api-key`);
    const appId = e["appId"] === undefined ? undefined : str(e["appId"], `endpoints.${name}.appId`);
    if (appId && /[^\x20-\x7e]/.test(appId)) throw new ModelConfigError(`endpoints.${name}.appId 必须是可打印的 ASCII 字符串`);
    const format = e.json;
    if (format !== undefined && format !== "schema" && format !== "object" && format !== "none") {
      throw new ModelConfigError("手机决策输出格式应为 schema、object 或 none");
    }
    endpoints[name] = { baseUrl: normalizeBaseUrl(baseUrl, protocol), apiKey, protocol, auth,
      ...(format ? { json: format } : {}), ...(appId ? { appId } : {}) };
  }

  const roles: ModelsConfig["roles"] = {};
  for (const [name, v] of Object.entries(obj(o["roles"], "roles"))) {
    if (!ROLES.includes(name as ModelRole)) throw new ModelConfigError(`未知角色 ${name}；可用：${ROLES.join("、")}`);
    const r = obj(v, `roles.${name}`);
    const endpoint = str(r["endpoint"], `roles.${name}.endpoint`);
    if (!endpoints[endpoint]) throw new ModelConfigError(`roles.${name}.endpoint 指向不存在的接口 ${endpoint}`);
    const price = r["price"] === undefined ? undefined : obj(r["price"], `roles.${name}.price`);
    roles[name as ModelRole | SmaModelRole] = {
      endpoint,
      model: str(r["model"], `roles.${name}.model`),
      vision: r["vision"] === undefined ? false : bool(r["vision"], `roles.${name}.vision`),
      // 手机决策需要同时容纳模型思考和完整动作 JSON。1024 经常在正文开始前耗尽，
      // 让默认值覆盖常见视觉决策，仍允许用户按模型能力显式调小或调大。
      maxTokens: r["maxTokens"] === undefined ? 4096 : posInt(r["maxTokens"], `roles.${name}.maxTokens`),
      thinkingBudget: r["thinkingBudget"] === undefined ? 0 : nonNegInt(r["thinkingBudget"], `roles.${name}.thinkingBudget`),
      timeoutMs: r["timeoutMs"] === undefined ? 60_000 : posInt(r["timeoutMs"], `roles.${name}.timeoutMs`),
      ...(price ? { price: { input: num(price["input"], "price.input"), output: num(price["output"], "price.output") } } : {}),
    };
  }
  return {
    consent: { screenshots: consent["screenshots"], uiTree: consent["uiTree"], acknowledgedAt: consent["acknowledgedAt"] },
    endpoints,
    roles,
  };
}

export function loadModelsConfig(path: string): ModelsConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ModelConfigError(`找不到模型配置 ${path}；请参照 models.example.json 创建`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ModelConfigError(`模型配置 ${path} 不是合法的 JSON`);
  }
  return parseModelsConfig(raw);
}

/**
 * 模型路由的来源（契约 §1.2）：嵌入式由宿主在握手时下发，引擎不读本地配置文件、不读 .env；
 * 开发与评测退回本地文件。两条路二选一，**注入优先**——宿主给了就用宿主的，不偷偷回落。
 */
export interface ModelRoutesInput {
  /** 宿主下发的路由（未经解析的 JSON）。给了就不再读任何文件。 */
  injected?: unknown;
  /** 开发/评测用的本地配置文件路径。 */
  fallbackFile?: string;
}

export function resolveModelsConfig(input: ModelRoutesInput = {}): ModelsConfig {
  if (input.injected !== undefined) {
    // 注入的内容不合法就直接报错：悄悄回落到本地文件，会让「宿主下发的配置没生效」这种问题变得更难查
    return parseModelsConfig(input.injected);
  }
  if (input.fallbackFile) return loadModelsConfig(input.fallbackFile);
  throw new ModelConfigError("没有模型路由：应由宿主在握手时下发，或指定本地配置文件");
}

/** 角色路由：角色自己的配置，没有则用 default；都没有返回 null。 */
export function resolveRole(cfg: ModelsConfig, role: ModelRole): { role: RoleConfig; endpoint: EndpointConfig } | null {
  const r = cfg.roles[role] ?? cfg.roles.default;
  if (!r) return null;
  return { role: r, endpoint: cfg.endpoints[r.endpoint]! };
}

/** 两个 SDK 分别自拼 /chat/completions 和 /v1/messages；保留代理的路径前缀。 */
export function normalizeBaseUrl(u: string, protocol: EndpointConfig["protocol"] = "openai"): string {
  const m = u.match(/^(https?:\/\/)(.*)$/)!;
  const base = m[2]!.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return m[1] + (protocol === "anthropic" ? base.replace(/\/v1(?:\/messages)?$/, "") : base.replace(/\/chat\/completions$/, ""));
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ModelConfigError(`${what} 必须是对象`);
  return v as Record<string, unknown>;
}
function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new ModelConfigError(`${what} 必须是非空字符串`);
  return v.trim();
}
function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") throw new ModelConfigError(`${what} 必须是 true 或 false`);
  return v;
}
function num(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new ModelConfigError(`${what} 必须是非负数`);
  return v;
}
function nonNegInt(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new ModelConfigError(`${what} 必须是非负整数`);
  return v;
}
function posInt(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new ModelConfigError(`${what} 必须是正整数`);
  return v;
}
