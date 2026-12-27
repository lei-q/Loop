import type { EndpointConfig, RoleConfig } from "./config.ts";
import type { ModelClient, ModelRequest, ModelResponse, ModelRole } from "./client.ts";
import { QUOTA_EXHAUSTED } from "../../../shared/model-retry.ts";
import { resolveRole, type ModelsConfig } from "./config.ts";
import { TRUNCATED, classifyModelError, retryDelayMs, retryPolicy, type RetryOptions } from "./errors.ts";

export type ClientFactory = (endpoint: EndpointConfig, role: RoleConfig) => ModelClient;

/**
 * 角色路由：把一次调用按角色分派到用户配置的模型与 API Key。
 * - 按数据外发同意与模型能力去掉截图：没同意或模型不能看图时不发截图；
 * - 按角色超时；超时与服务商报错都返回 ok=false，不抛异常（守卫判定据此走“拿不准”分支）。
 */
export class ModelRouter {
  private readonly unsupportedFormat = new Set<ModelRole>();
  private readonly clients = new Map<string, ModelClient>();
  private readonly cfg: ModelsConfig;
  private readonly factory: ClientFactory;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxDurationMs: number;

  constructor(cfg: ModelsConfig, factory: ClientFactory, now: () => number = Date.now, opts: RetryOptions = {}) {
    this.cfg = cfg;
    this.factory = factory;
    this.now = now;
    this.sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.maxDurationMs = opts.maxDurationMs ?? Infinity;
  }

  /** 该角色配置的模型能否看截图（且用户同意发截图）。 */
  canSeeScreens(role: ModelRole): boolean {
    const r = resolveRole(this.cfg, role);
    return !!r && r.role.vision && this.cfg.consent.screenshots;
  }

  /** 用户是否同意发控件树文字。 */
  get mayShareUiTree(): boolean {
    return this.cfg.consent.uiTree;
  }

  /** Escalation is opt-in. A default model is never treated as a second route. */
  canEscalate(role: "advisor" | "fallback"): boolean {
    return !!this.cfg.roles[role] && (this.mayShareUiTree || this.canSeeScreens(role));
  }

  async call(role: ModelRole, req: ModelRequest, beforeAttempt?: () => void): Promise<ModelResponse> {
    const resolved = resolveRole(this.cfg, role);
    if (!resolved) return fail("", `角色 ${role} 没有配置模型`, 0, false);
    const { role: rc, endpoint } = resolved;
    const parts = this.canSeeScreens(role) ? req.parts : req.parts.filter((p) => p.type !== "image");
    const key = role;
    let client = this.clients.get(key);
    if (!client) {
      client = this.factory(endpoint, rc);
      this.clients.set(key, client);
    }
    // 正文额度 + 思考额度：思考也占输出上限，分开给才不会互相挤占
    const base = (req.maxTokens ?? rc.maxTokens) + rc.thinkingBudget;
    let attemptMaxTokens = base;
    const policy = retryPolicy(role);
    const deadline = this.now() + this.maxDurationMs;
    let totalCost = 0;
    let totalLatency = 0;
    const tokens = { input: 0, output: 0 };
    let incompleteUsage = false;
    let retried = false;
    let retryIndex = 0;
    let truncationRetries = 0;
    for (;;) {
      // 授权可能在退避等待中失效。检查失败直接终止，不能作为服务端错误继续重试。
      beforeAttempt?.();
      const timeoutMs = Math.min(rc.timeoutMs, deadline - this.now());
      if (timeoutMs <= 0) return {
        ...fail(rc.model, "模型请求总时限已到", totalLatency, true), cost: totalCost, tokens,
        attempts: retryIndex + truncationRetries, incompleteUsage, retried, errorKind:"timeout",
      };
      const decisionSchema = this.unsupportedFormat.has(role) ? undefined : req.decisionSchema;
      const planning = role === "execution_decision" || role === "advisor" || role === "fallback";
      const retryHint = planning && truncationRetries > 0
        ? "上一轮输出达到上限。现在只返回一个最短且完整的动作 JSON，省略 observe 和冗长 reason，不要解释，不要输出 Markdown。"
        : "";
      const r = await this.attempt(
        {...rc,timeoutMs},
        endpoint,
        client,
        { ...req, role, decisionSchema, ...(retryHint ? { system: `${req.system}\n${retryHint}` } : {}) },
        parts,
        attemptMaxTokens,
      );
      totalCost += r.cost;
      totalLatency += r.latencyMs;
      tokens.input += r.tokens.input;
      tokens.output += r.tokens.output;
      if (!r.tokens.input && !r.tokens.output) incompleteUsage = true;
      const merged = (x: ModelResponse): ModelResponse => ({
        ...x,
        tokens,
        attempts: 1 + retryIndex + truncationRetries,
        ...(incompleteUsage && retried ? { incompleteUsage: true } : {}),
        cost: totalCost,
        latencyMs: totalLatency,
        ...(retried ? { retried: true } : {}),
      });
      if (r.ok) return merged(r);
      // Some OpenAI-compatible gateways reject response_format before generation.
      if (decisionSchema && endpoint.json && endpoint.json !== "none" && endpoint.protocol !== "anthropic" &&
          /response_format|json_schema|json_object/i.test(r.error ?? "") &&
          /unsupported|not supported|unknown parameter|unrecognized|不支持/i.test(r.error ?? "")) {
        this.unsupportedFormat.add(role);
        retryIndex++;
        retried = true;
        continue;
      }
      // 额度用尽：重试只是空耗，直接如实返回并标出来
      if (!r.timedOut && QUOTA_EXHAUSTED.test(r.error ?? "")) return merged({ ...r, quotaExhausted: true, errorKind: "quota" });
      // 输出被截断：翻倍重试。裁判模型的提示包含轨迹和多张截图，允许多次翻倍，
      // 避免思考过程耗尽 1024/2048 后直接让复核失败。
      if (!r.timedOut && TRUNCATED.test(r.error ?? "")) {
        // Vision planners often spend the first output budget on reasoning.
        const maxTruncationRetries = 3;
        if (truncationRetries < maxTruncationRetries) {
          const bigger = Math.min(attemptMaxTokens * 2, MAX_TOKENS);
          if (bigger <= attemptMaxTokens) return merged({ ...r, errorKind: "truncated" });
          retried = true;
          truncationRetries++;
          attemptMaxTokens = bigger;
          continue;
        }
        return merged({ ...r, errorKind: "truncated" });
      }
      const advice = classifyModelError(r.error ?? "", { timedOut: r.timedOut });
      if (advice.retryable && retryIndex < policy.maxRetries) {
        const wait = retryDelayMs(retryIndex, policy, advice.retryAfterMs, this.random);
        if (this.now() + wait >= deadline) return merged({...r, errorKind:advice.kind});
        retryIndex++;
        retried = true;
        if (wait > 0) await this.sleep(wait);
        continue;
      }
      return merged({ ...r, errorKind: advice.kind });
    }
  }

  private async attempt(
    rc: RoleConfig,
    endpoint: EndpointConfig,
    client: ModelClient,
    req: ModelRequest,
    parts: ModelRequest["parts"],
    maxTokens: number,
  ): Promise<ModelResponse> {
    const started = this.now();
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, rc.timeoutMs);
    try {
      const r = await Promise.race([
        client.complete({ ...req, parts, maxTokens }, ac.signal),
        new Promise<never>((_, reject) => ac.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true })),
      ]);
      const cost = r.cost || (rc.price ? (r.tokens.input * rc.price.input + r.tokens.output * rc.price.output) / 1e6 : 0);
      return { ok: r.error === null, text: r.text, error: r.error, model: rc.model, tokens: r.tokens, cost, latencyMs: this.now() - started, timedOut: false };
    } catch (e) {
      return fail(rc.model, timedOut ? `超时（${rc.timeoutMs} ms）` : redact(String((e as Error)?.message ?? e), endpoint.apiKey), this.now() - started, timedOut);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 重试时的上限：翻倍但不无限涨，避免一次截断把花费放大太多。 */
const MAX_TOKENS = 16_384;

function fail(model: string, error: string, latencyMs: number, timedOut: boolean): ModelResponse {
  return { ok: false, text: "", error, model, tokens: { input: 0, output: 0 }, cost: 0, latencyMs, timedOut };
}

/** 报错信息里万一带上了 API Key，替换掉。 */
export function redact(s: string, apiKey: string): string {
  return apiKey ? s.split(apiKey).join("***") : s;
}
