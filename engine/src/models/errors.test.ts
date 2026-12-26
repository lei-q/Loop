import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ClientResult, ModelClient, ModelRequest } from "./client.ts";
import { parseModelsConfig } from "./config.ts";
import { MAX_RETRY_AFTER_MS, classifyModelError, parseRetryAfterMs, retryDelayMs, retryPolicy } from "./errors.ts";
import { ModelRouter } from "./router.ts";

function cfg(roles?: Record<string, unknown>) {
  return parseModelsConfig({
    consent: { screenshots: false, uiTree: false, acknowledgedAt: "2026-12-17" },
    endpoints: { main: { baseUrl: "https://example.com/v1", apiKey: "secret-key" } },
    roles: {
      default: { endpoint: "main", model: "m" },
      guard_judgment: { endpoint: "main", model: "m" },
      learning: { endpoint: "main", model: "m" },
      ...roles,
    },
  });
}

class Sequence implements ModelClient {
  requests: ModelRequest[] = [];
  private readonly answers: Array<string | ClientResult>;
  constructor(answers: Array<string | ClientResult>) {
    this.answers = answers;
  }
  async complete(req: ModelRequest): Promise<ClientResult> {
    this.requests.push(req);
    const a = this.answers.shift() ?? "{}";
    return typeof a === "string" ? { text: a, error: null, tokens: { input: 10, output: 5 }, cost: 0.001 } : a;
  }
}

const failWith = (error: string): ClientResult => ({ text: "", error, tokens: { input: 0, output: 0 }, cost: 0 });

describe("模型错误分类", () => {
  test("限流 / 过载 / 5xx / 网络抖动：可重试；其余类别不重试", () => {
    for (const msg of ["429 rate limit reached", "Rate limit exceeded", "请求过于频繁，已限流"]) {
      const a = classifyModelError(msg);
      assert.equal(a.kind, "rate_limit", msg);
      assert.equal(a.retryable, true, msg);
    }
    for (const msg of ["529 overloaded", "503 Service Unavailable"]) {
      assert.deepEqual([classifyModelError(msg).kind, classifyModelError(msg).retryable], ["overloaded", true], msg);
    }
    for (const msg of ["500 Internal Server Error", "socket hang up", "fetch failed", "ECONNRESET"]) {
      assert.deepEqual([classifyModelError(msg).kind, classifyModelError(msg).retryable], ["server_error", true], msg);
    }
    assert.deepEqual([classifyModelError("超时（50 ms）").kind, classifyModelError("超时（50 ms）").retryable], ["timeout", false]);
    assert.equal(classifyModelError("", { timedOut: true }).retryable, false, "超时不重试");
    for (const [msg, kind] of [
      ["401 unauthorized", "auth"],
      ["402 billing error", "quota"],
      ["billing error on account", "billing"],
      ["余额不足请充值", "quota"],
      ["404 model not found", "model_not_found"],
      ["maximum context length is 128000 tokens", "context_overflow"],
      ["content policy violation", "content_policy"],
      ["输出被截断（maxTokens=1024 不够）", "truncated"],
    ] as const) {
      const a = classifyModelError(msg);
      assert.equal(a.kind, kind, msg);
      assert.equal(a.retryable, false, msg);
    }
  });

  test("解析 Retry-After 与各种重置时间写法", () => {
    assert.equal(parseRetryAfterMs("Retry-After: 30"), 30_000);
    assert.equal(parseRetryAfterMs("retry-after: 1500ms"), 1500);
    assert.equal(parseRetryAfterMs("try again in 6m0s"), 360_000);
    assert.equal(parseRetryAfterMs("resets in 4hr 5min"), 4 * 3_600_000 + 5 * 60_000);
    assert.equal(parseRetryAfterMs("429 rate limit reached"), undefined);
    const a = classifyModelError("Rate limit exceeded. Retry-After: 2");
    assert.equal(a.kind, "rate_limit");
    assert.equal(a.retryAfterMs, 2000);
  });

  test("退避：指数 + 抖动；Retry-After 优先且封顶", () => {
    const p = retryPolicy("execution_decision");
    assert.deepEqual([p.maxRetries, p.baseMs, p.capMs], [2, 500, 6000]);
    assert.equal(retryPolicy("guard_judgment").maxRetries, 0);
    assert.equal(retryPolicy("learning").maxRetries, 3);
    assert.equal(retryPolicy("evolution").maxRetries, 3);
    assert.equal(retryDelayMs(0, p, undefined, () => 0), 250);
    assert.equal(retryDelayMs(0, p, undefined, () => 1), 500);
    assert.equal(retryDelayMs(1, p, undefined, () => 1), 1000);
    assert.equal(retryDelayMs(10, p, undefined, () => 1), 6000, "封顶");
    assert.equal(retryDelayMs(0, p, 2000, () => 1), 2000, "Retry-After 优先");
    assert.equal(retryDelayMs(0, p, 100_000, () => 1), MAX_RETRY_AFTER_MS, "Retry-After 封顶");
  });
});

describe("模型路由：重试策略", () => {
  function routed(client: Sequence, roleCfg = cfg()) {
    const sleeps: number[] = [];
    const r = new ModelRouter(roleCfg, () => client, () => 1000, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    return { r, sleeps };
  }

  test("后台总时限不足以等待服务恢复时，保留本次费用并停止退避", async () => {
    const client = new Sequence([{...failWith("429 Retry-After: 30"),cost:0.01}, "ok"]);
    const router = new ModelRouter(cfg(),()=>client,()=>1000,{maxDurationMs:1000,sleep:async()=>{}});
    const res = await router.call("learning",{system:"",parts:[]});
    assert.equal(res.ok,false);
    assert.equal(res.cost,0.01);
    assert.equal(client.requests.length,1);
  });

  test("限流后成功：抖动退避重试一次，累计成本并标记 retried", async () => {
    const client = new Sequence([failWith("429 rate limit exceeded"), "ok"]);
    const { r, sleeps } = routed(client);
    const res = await r.call("execution_decision", { system: "", parts: [] });
    assert.equal(res.ok, true);
    assert.equal(client.requests.length, 2);
    assert.deepEqual(sleeps, [250]);
    assert.equal(res.attempts,2);
    assert.equal(res.incompleteUsage,true);
    assert.equal(res.retried, true);
    assert.ok(Math.abs(res.cost - 0.001) < 1e-12, "成功那次的花费照样记");
  });

  test("Retry-After 生效：按给定等待时间重试", async () => {
    const client = new Sequence([failWith("Rate limit exceeded. Retry-After: 3"), "ok"]);
    const { r, sleeps } = routed(client);
    const res = await r.call("execution_decision", { system: "", parts: [] });
    assert.equal(res.ok, true);
    assert.deepEqual(sleeps, [3000]);
  });

  test("可重试错误达到上限后如实失败，并带错误类别", async () => {
    const client = new Sequence([failWith("503 Service Unavailable"), failWith("503 Service Unavailable"), failWith("503 Service Unavailable")]);
    const { r, sleeps } = routed(client);
    const res = await r.call("execution_decision", { system: "", parts: [] });
    assert.equal(res.ok, false);
    assert.equal(client.requests.length, 3, "初次 + 2 次重试");
    assert.deepEqual(sleeps, [250, 500]);
    assert.equal(res.errorKind, "overloaded");
    assert.equal(res.retried, true);
  });

  test("守卫判定限流不重试（要尽快拿不准即放行）；鉴权错误不重试", async () => {
    const guardClient = new Sequence([failWith("429 rate limit reached"), "ok"]);
    const g = routed(guardClient);
    const gres = await g.r.call("guard_judgment", { system: "", parts: [] });
    assert.equal(gres.ok, false);
    assert.equal(guardClient.requests.length, 1);
    assert.equal(gres.errorKind, "rate_limit");

    const authClient = new Sequence([failWith("401 unauthorized"), "ok"]);
    const a = routed(authClient);
    const ares = await a.r.call("execution_decision", { system: "", parts: [] });
    assert.equal(ares.ok, false);
    assert.equal(authClient.requests.length, 1);
    assert.equal(ares.errorKind, "auth");
  });

  test("学习角色重试更多、退避更长", async () => {
    const client = new Sequence([failWith("500 Internal Server Error"), failWith("500 Internal Server Error"), failWith("500 Internal Server Error"), failWith("500 Internal Server Error")]);
    const { r, sleeps } = routed(client);
    const res = await r.call("learning", { system: "", parts: [] });
    assert.equal(res.ok, false);
    assert.equal(client.requests.length, 4, "初次 + 3 次重试");
    assert.deepEqual(sleeps, [500, 1000, 2000]);
    assert.equal(res.errorKind, "server_error");
  });
});
