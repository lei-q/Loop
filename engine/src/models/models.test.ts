import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import { runTask, type Observation, type Observer, type PlannerView, type ScreenElement, type TaskSpec } from "../execution/loop.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import type { ClientResult, ModelClient, ModelRequest } from "./client.ts";
import { ModelConfigError, parseModelsConfig, type ModelsConfig } from "./config.ts";
import { ModelPlanner, parseDecision, targetFor, toStep, type Decision } from "./planner.ts";
import { ModelRouter } from "./router.ts";
import { observeEngineTransport, piClient } from "./pi-client.ts";
import { ModelJudge } from "./judge.ts";
import { configureLens, readLens, withLens } from "../../../shared/lens.ts";

const KEY = "sk-secret-123456";

function rawConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consent: { screenshots: true, uiTree: true, acknowledgedAt: "2026-12-07" },
    endpoints: { main: { baseUrl: "https://example.com/v1/", apiKey: KEY } },
    roles: { default: { endpoint: "main", model: "cheap" }, execution_decision: { endpoint: "main", model: "vl", vision: true, timeoutMs: 50, price: { input: 1, output: 2 } } },
    ...over,
  };
}

/** 假客户端：按顺序返回预设的回答，并记下收到的请求。 */
class FakeClient implements ModelClient {
  requests: ModelRequest[] = [];
  private readonly answers: (string | ClientResult | "hang")[];
  constructor(answers: (string | ClientResult | "hang")[]) {
    this.answers = answers;
  }
  async complete(req: ModelRequest, signal: AbortSignal): Promise<ClientResult> {
    this.requests.push(req);
    const a = this.answers.shift() ?? "{}";
    if (a === "hang") return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    return typeof a === "string" ? { text: a, error: null, tokens: { input: 1000, output: 100 }, cost: 0 } : a;
  }
}

function router(client: FakeClient, cfg: ModelsConfig = parseModelsConfig(rawConfig())): ModelRouter {
  return new ModelRouter(cfg, () => client);
}

describe("模型配置", () => {
  test("合法配置：去掉地址末尾斜杠，未配置项取默认值", () => {
    const c = parseModelsConfig(rawConfig());
    assert.equal(c.endpoints["main"]!.baseUrl, "https://example.com/v1");
    assert.equal(c.endpoints["main"]!.protocol, "openai");
    assert.equal(c.endpoints["main"]!.auth, "bearer");
    assert.equal(c.roles.default!.vision, false);
    assert.equal(c.roles.default!.maxTokens, 4096);
  });

  test("接口地址误填完整路径或重复斜杠时规范化", async () => {
    const { normalizeBaseUrl } = await import("./config.ts");
    assert.equal(normalizeBaseUrl("https://api.x.com//v1/chat/completions"), "https://api.x.com/v1");
    assert.equal(normalizeBaseUrl("https://api.x.com/v1/"), "https://api.x.com/v1");
  });

  test("拒绝未知协议、鉴权和非法来源标记，不回显密钥", () => {
    for (const bad of [{ protocol: KEY }, { auth: KEY }, { appId: 1 }, { appId: " " }, { appId: "a\nb" }]) {
      const main = { baseUrl: "http://127.0.0.1:9", apiKey: KEY, ...bad };
      assert.throws(() => parseModelsConfig(rawConfig({ endpoints: { main } })), (e) => e instanceof ModelConfigError && !e.message.includes(KEY));
    }
  });

  test("必须明确填写数据外发同意", () => {
    assert.throws(() => parseModelsConfig(rawConfig({ consent: { screenshots: true } })), ModelConfigError);
    assert.throws(() => parseModelsConfig(rawConfig({ consent: undefined })), ModelConfigError);
  });

  test("未知角色、指向不存在的接口都拒绝；报错信息不含 API Key", () => {
    assert.throws(() => parseModelsConfig(rawConfig({ roles: { planner: { endpoint: "main", model: "x" } } })), /未知角色/);
    try {
      parseModelsConfig(rawConfig({ roles: { default: { endpoint: "other", model: "x" } } }));
      assert.fail("应当报错");
    } catch (e) {
      assert.ok(e instanceof ModelConfigError);
      assert.ok(!e.message.includes(KEY));
    }
  });

  test("接受宿主随握手附带的 SMA 专用路由", () => {
    const c = parseModelsConfig(rawConfig({
      roles: {
        sma_text: { endpoint: "main", model: "text-model" },
        sma_vision: { endpoint: "main", model: "vision-model", vision: true },
        sma_image: { endpoint: "main", model: "image-model" },
      },
    }));
    assert.equal(c.roles.sma_text?.model, "text-model");
    assert.equal(c.roles.sma_vision?.vision, true);
    assert.equal(c.roles.sma_image?.model, "image-model");
  });
});

describe("pi-ai 本地假端点", () => {
  test("决策流解析完整候选，服务拒绝 schema 后按原协议重试并记账", async t => {
    const requests: Record<string, unknown>[] = [];
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(await new Request(input, init).json() as Record<string, unknown>);
      if (requests.length === 1) return Response.json({ error: { message: "response_format json_schema not supported" } }, { status: 400 });
      const parts = ['{"action":"tap",', '"element":1}', ' '];
      const body = parts.map((content, i) => "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: i === 2 ? "stop" : null }] }) + "\n\n").join("");
      return new Response(body + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    });
    const cfg = parseModelsConfig(rawConfig({ endpoints: { main: { baseUrl: "http://127.0.0.1:9/v1", apiKey: KEY, json: "schema" } },
      roles: { default: { endpoint: "main", model: "demo" } } }));
    const router = new ModelRouter(cfg, piClient);
    const req: ModelRequest = { system: "JSON", parts: [{ type: "text", text: "read" }], decisionSchema: { type: "object" }, onDecisionText: text => seen.push(text) };
    const result = await router.call("execution_decision", req);
    assert.equal(result.ok, true, String(result.error));
    assert.equal(result.attempts, 2);
    assert.deepEqual(seen, ['{"action":"tap","element":1}']);
    await router.call("execution_decision", req);
    assert.equal(requests.length, 3);
    assert.ok(requests[0]!.response_format);
    assert.equal(requests[1]!.response_format, undefined);
    assert.equal(requests[2]!.response_format, undefined);
  });
  const anthropic = [
    { type: "message_start", message: { id: "test", usage: { input_tokens: 1000, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 100 } },
    { type: "message_stop" },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const openai = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })}\n\ndata: [DONE]\n\n`;

  for (const c of [
    { name: "旧文件", endpoint: {}, suffix: "/v1/chat/completions/", path: "/v1/chat/completions", bearer: true, screenshots: true },
    { name: "OpenAI 自定义鉴权", endpoint: { protocol: "openai", auth: "x-api-key", appId: "loop" }, suffix: "/v1/", path: "/v1/chat/completions", bearer: false, screenshots: false },
    { name: "Anthropic 默认鉴权", endpoint: { protocol: "anthropic" }, suffix: "/v1/", path: "/v1/messages", bearer: false, screenshots: true },
    { name: "Anthropic 代理", endpoint: { protocol: "anthropic", auth: "bearer", appId: "loop" }, suffix: "//v1/messages/", path: "/v1/messages", bearer: true, screenshots: false },
  ]) {
    test(`${c.name}：路径、鉴权、截图同意和美元单价`, async (t) => {
      const base = "http://127.0.0.1:9/proxy";
      const requests: Request[] = [];
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return new Response(c.endpoint.protocol === "anthropic" ? anthropic : openai, { headers: { "Content-Type": "text/event-stream" } });
      });
      const cfg = parseModelsConfig(rawConfig({
        endpoints: { main: { baseUrl: base + c.suffix, apiKey: "local-test", ...c.endpoint } },
        roles: { default: { endpoint: "main", model: "vl", vision: true, price: { input: 1, output: 2 } } },
        consent: { screenshots: c.screenshots, uiTree: false, acknowledgedAt: "2026-12-14" },
      }));
      const dir = mkdtempSync(join(tmpdir(), "lens-engine-"));
      const previous = process.env.LOOP_LENS_DIR;
      process.env.LOOP_LENS_DIR = dir;
      t.after(() => {
        if (previous) process.env.LOOP_LENS_DIR = previous;
        else delete process.env.LOOP_LENS_DIR;
        rmSync(dir, { recursive: true, force: true });
      });
      configureLens("deep");
      const restore = observeEngineTransport();
      t.after(() => restore?.());
      const result = await withLens("engine", { task: "hi", errand: "err-123" }, () => new ModelRouter(cfg, piClient).call("execution_decision", {
        system: "test", parts: [{ type: "text", text: "hi" }, { type: "image", data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }],
      }));
      const run = readLens()[0]!;
      assert.equal(run.calls[0]?.role, "execution_decision");
      assert.equal(run.calls[0]?.status, 200);
      assert.equal(run.calls[0]?.text, "ok");
      assert.equal(run.calls[0]?.parts.some(p => p.kind === "附件"), c.screenshots);
      assert.doesNotMatch(JSON.stringify(run), /AQID|local-test/);
      assert.equal(requests.length, 1);
      const req = requests[0]!;
      assert.equal(new URL(req.url).pathname, `/proxy${c.path}`);
      assert.equal(req.headers.get("authorization"), c.bearer ? "Bearer local-test" : null);
      assert.equal(req.headers.get("x-api-key"), c.bearer ? null : "local-test");
      assert.equal(req.headers.get("X-OneCloud-App"), c.endpoint.appId ?? null);
      const body = await req.text();
      assert.equal(JSON.parse(body).stream, true);
      assert.equal(body.includes("AQID"), c.screenshots);
      assert.equal(result.error, null);
      assert.equal(result.text, "ok");
      assert.deepEqual(result.tokens, { input: 1000, output: 100 });
      assert.ok(Math.abs(result.cost - 0.0012) < 1e-12);
    });
  }
});

describe("角色路由", () => {
  test("没单独配置的角色用 default", async () => {
    const seen: string[] = [];
    const r = new ModelRouter(parseModelsConfig(rawConfig()), (_e, role) => {
      seen.push(role.model);
      return new FakeClient(["ok"]);
    });
    assert.equal((await r.call("judging", { system: "", parts: [] })).model, "cheap");
    assert.equal((await r.call("execution_decision", { system: "", parts: [] })).model, "vl");
    assert.deepEqual(seen, ["cheap", "vl"]);
  });

  const img = { type: "image" as const, data: new Uint8Array([1]), mimeType: "image/png" };

  test("模型不能看图，或用户没同意发截图：不发截图", async () => {
    const c1 = new FakeClient(["a"]);
    await router(c1).call("judging", { system: "", parts: [{ type: "text", text: "t" }, img] });
    assert.equal(c1.requests[0]!.parts.length, 1, "default 模型不能看图");

    const c2 = new FakeClient(["a"]);
    const noConsent = parseModelsConfig(rawConfig({ consent: { screenshots: false, uiTree: true, acknowledgedAt: "x" } }));
    await router(c2, noConsent).call("execution_decision", { system: "", parts: [{ type: "text", text: "t" }, img] });
    assert.equal(c2.requests[0]!.parts.length, 1);

    const c3 = new FakeClient(["a"]);
    await router(c3).call("execution_decision", { system: "", parts: [{ type: "text", text: "t" }, img] });
    assert.equal(c3.requests[0]!.parts.length, 2);
  });

  test("超时返回 ok=false 且标记超时，不抛异常；按单价记账", async () => {
    const t = await router(new FakeClient(["hang"])).call("execution_decision", { system: "", parts: [] });
    assert.equal(t.ok, false);
    assert.equal(t.timedOut, true);
    const ok = await router(new FakeClient(["x"])).call("execution_decision", { system: "", parts: [] });
    assert.ok(Math.abs(ok.cost - (1000 * 1 + 100 * 2) / 1e6) < 1e-12);
  });

  test("服务商报错里的 API Key 被替换", async () => {
    const c: ModelClient = { complete: async () => Promise.reject(new Error(`401 bad key ${KEY}`)) };
    const r = await new ModelRouter(parseModelsConfig(rawConfig()), () => c).call("judging", { system: "", parts: [] });
    assert.equal(r.ok, false);
    assert.ok(!r.error!.includes(KEY));
  });
});

describe("模型输出解析", () => {
  test("容忍代码块与前后文字", () => {
    const d = parseDecision('好的\n```json\n{"observe":"首页","action":"tap","element":3,"reason":"打开搜索"}\n```');
    assert.ok(typeof d !== "string");
    assert.equal(d.action, "tap");
    assert.equal(d.element, 3);
  });

  test("连着输出两个对象时取第一个；字符串里的括号不影响", () => {
    const d = parseDecision('{"action":"tap","element":8,"reason":"点「}」"} {"action":"back","reason":"r"}');
    assert.ok(typeof d !== "string");
    assert.equal(d.action, "tap");
    assert.equal(d.reason, "点「}」");
  });

  test("不合法的输出给出原因", () => {
    assert.equal(typeof parseDecision("我觉得应该点搜索"), "string");
    assert.match(parseDecision('{"action":"fly"}') as string, /action/);
    assert.match(parseDecision('{"action":"swipe","direction":"diagonal"}') as string, /direction/);
  });

  test("单一嵌套滑动等价于标准方向，混入其他动作、参数或矛盾方向时拒绝", () => {
    for (const direction of ["up", "down"]) {
      assert.deepEqual(parseDecision(JSON.stringify({ action: { swipe: direction } })),
        parseDecision(JSON.stringify({ action: "swipe", direction })));
    }
    for (const action of [{ swipe: "down", tap: 1 }, { swipe: "sideways" }, { tap: 1 }, { swipe: ["up"] }]) {
      assert.equal(typeof parseDecision(JSON.stringify({ action })), "string");
    }
    assert.equal(typeof parseDecision('{"action":{"swipe":"down"},"direction":"up"}'), "string");
    assert.equal(typeof parseDecision('{"action":{"swipe":"down"},"element":2}'), "string");
  });

  test("没有屏幕元素时可以按截图坐标点击（千分比），必须写明点的是什么（真机：美团外卖首页控件树抓不到）", () => {
    const obs = { package: "p", activity: null, fingerprint: null, texts: [], inputFocused: false, composerText: null, pageKind: null, elements: [], screen: { width: 720, height: 1612 }, raw: { treeXml: null, png: new Uint8Array([1]) } } as Observation;
    const view = {} as PlannerView;
    const d = parseDecision('{"action":"tap","point":[500,250],"label":"超市便利","reason":"r"}');
    assert.ok(typeof d !== "string");
    const step = toStep(d, obs, [], view);
    assert.ok(typeof step !== "string" && step.kind === "act");
    assert.deepEqual(step.action.args, { x: 360, y: 403 });
    assert.deepEqual(step.action.target, { bounds: [360, 403, 360, 403], label: "超市便利" });
    const noLabel = parseDecision('{"action":"tap","point":[500,250],"reason":"r"}');
    assert.match(toStep(noLabel as Decision, obs, [], view) as string, /label/);
    // 有元素列表、但坐标没落到任何列出的控件上：控件树漏了截图里的东西，仍按坐标点（带 label 交守卫审查）
    const el: ScreenElement = { text: "搜索", desc: "", clickable: true, editable: false, focused: false, bounds: [0, 0, 10, 10] };
    const miss = toStep(d, { ...obs, elements: [el] }, [el], view);
    assert.ok(typeof miss !== "string" && miss.kind === "act");
    assert.deepEqual(miss.action.args, { x: 360, y: 403 });
    // 没写 label 的坐标点击仍要补 label
    assert.match(toStep(noLabel as Decision, { ...obs, elements: [el] }, [el], view) as string, /label/);
    assert.match(parseDecision('{"action":"tap","point":[1200,5],"label":"x"}') as string, /point/);
  });

  test("按截图坐标点到了真实控件：落到哪个元素就点哪个，不强迫模型改报编号（真机 dy.profile 第二轮卡在搜索页）", () => {
    // 模型看着截图点账号入口（千分比坐标），控件树里确有这个账号行；旧逻辑只会反复要编号，始终点不进主页。
    const obs = { package: "com.ss.android.ugc.aweme", activity: "SearchResultActivity", fingerprint: null, texts: ["人民日报"], inputFocused: false, composerText: null, pageKind: null, screen: { width: 1440, height: 2560 } } as Observation;
    const account: ScreenElement = { text: "人民日报", desc: "人民日报，按钮", clickable: true, editable: false, focused: false, bounds: [24, 342, 720, 450] };
    const searchBox: ScreenElement = { text: "人民日报", desc: "", clickable: false, editable: true, focused: false, bounds: [24, 72, 1200, 204] };
    const elements = [searchBox, account];
    // 账号行中心 (372,396) → 千分比约 (258,155)
    const d = parseDecision('{"action":"tap","point":[258,155],"label":"人民日报账号","reason":"打开主页"}');
    assert.ok(typeof d !== "string");
    const step = toStep(d, obs, elements, {} as PlannerView);
    assert.ok(typeof step !== "string" && step.kind === "act", `应生成点击动作，实际：${JSON.stringify(step)}`);
    assert.equal(step.action.primitive, "act.tap");
    // 「人民日报」在搜索框和账号行各出现一次，文字不唯一，按唯一的描述定位（与真实轨迹最终用的目标一致）
    assert.deepEqual(step.action.target, { content_desc: "人民日报，按钮", bounds: [24, 342, 720, 450] });
    // 坐标落到禁用元素：不点
    const disabled = toStep(d, obs, [{ ...account, enabled: false }], {} as PlannerView);
    assert.equal(typeof disabled, "string");
    // 坐标没落到任何列出的控件（账号卡片常不进元素列表）：按坐标点，不再反复要编号
    const miss = parseDecision('{"action":"tap","point":[500,900],"label":"空白","reason":"r"}');
    const missStep = toStep(miss as Decision, obs, elements, {} as PlannerView);
    assert.ok(typeof missStep !== "string" && missStep.kind === "act");
    assert.deepEqual(missStep.action.args, { x: 720, y: 2304 });
    // 没写 label 才驳回
    const noLabel = parseDecision('{"action":"tap","point":[500,900],"reason":"r"}');
    assert.match(toStep(noLabel as Decision, obs, elements, {} as PlannerView) as string, /label/);
  });

  test("禁用的保存按钮不生成动作；可用或状态未知时保留原行为", () => {
    const d = parseDecision('{"action":"tap","element":0,"reason":"保存简介"}');
    assert.ok(typeof d !== "string");
    const save: ScreenElement = { text: "保存", desc: "", clickable: true, editable: false, focused: false, bounds: [0, 0, 10, 10] };
    const obs: Observation = { package: "p", activity: null, fingerprint: null, texts: ["保存"], inputFocused: false, composerText: null, pageKind: null };
    for (const enabled of [false, true, undefined]) {
      const elements = [{ ...save, enabled }];
      const step = toStep(d, { ...obs, elements }, elements, {} as PlannerView);
      if (enabled === false) {
        assert.equal(typeof step, "string");
        assert.match(step as string, /编号 0.*已禁用/);
      } else {
        assert.ok(typeof step !== "string" && step.kind === "act");
        assert.equal(step.action.primitive, "act.tap");
      }
    }
  });

  test("点击目标：文字唯一时按文字重新定位；重复或取自子控件时只用坐标", () => {
    const el = (text: string, extra: Partial<ScreenElement> = {}): ScreenElement => ({ text, desc: "", clickable: true, editable: false, focused: false, bounds: [0, 0, 10, 10], ...extra });
    const all = [el("搜索"), el("关注"), el("关注", { bounds: [0, 500, 10, 510] }), el("美食 探店", { labelFromChildren: true })];
    assert.deepEqual(targetFor(all[0]!, all), { text: "搜索", bounds: [0, 0, 10, 10] });
    assert.deepEqual(targetFor(all[1]!, all), { bounds: [0, 0, 10, 10], label: "关注" });
    assert.deepEqual(targetFor(all[3]!, all), { bounds: [0, 0, 10, 10], label: "美食 探店" });
    // 真机：容器描述为“我”，里面套着文字为“我”的子控件，是同一个按钮
    const tab = { text: "", desc: "我", clickable: true, editable: false, focused: false, bounds: [1152, 2425, 1440, 2560] as [number, number, number, number] };
    const child = { text: "我", desc: "", clickable: false, editable: false, focused: false, bounds: [1272, 2466, 1320, 2521] as [number, number, number, number] };
    assert.deepEqual(targetFor(tab, [tab, child]), { content_desc: "我", bounds: tab.bounds });
  });
});

// ---------------------------------------------------------------------------
// 接入运行循环
// ---------------------------------------------------------------------------

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const APP = "com.xingin.xhs";

/** 首页有“搜索”按钮；搜索页有输入框和“发送”按钮（用来验证模型想发送时会被守卫转草稿）。 */
class Phone implements Observer, Executor {
  page: "home" | "search" | "chat" = "home";
  composer = "";
  executed: string[] = [];
  /** 收到的滑动参数（检查端点是否留在安全区）。 */
  swipes: Array<Record<string, unknown>> = [];
  /** 屏幕尺寸；默认 1080x2400，个别用例改成真机那种 physical/override 不一致的尺寸。 */
  screen = { width: 1080, height: 2400 };
  async observe(): Promise<Observation> {
    const els: ScreenElement[] =
      this.page === "home"
        ? [{ text: "搜索", desc: "", clickable: true, editable: false, focused: false, bounds: [0, 0, 100, 100] }]
        : [
            { text: this.composer, desc: "", clickable: true, editable: true, focused: true, bounds: [0, 0, 500, 100] },
            { text: "发送", desc: "", clickable: true, editable: false, focused: false, bounds: [500, 0, 600, 100] },
          ];
    return {
      package: APP,
      activity: this.page,
      fingerprint: `fp-${this.page}-${this.composer}`,
      texts: els.map((e) => e.text).filter(Boolean),
      inputFocused: this.page !== "home",
      composerText: this.page !== "home" ? this.composer : null,
      pageKind: this.page === "chat" ? "chat" : null,
      elements: els,
      screen: this.screen,
      raw: { treeXml: "<hierarchy/>", png: new Uint8Array([137, 80, 78, 71]) },
    };
  }
  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
    this.executed.push(primitive);
    if (primitive === "act.swipe") {
      this.swipes.push(args);
      return { ok: true, error: null };
    }
    if (primitive === "act.tap" && target?.text === "搜索") this.page = "search";
    else if (primitive === "act.input") this.composer = String(args["text"]);
    else return { ok: false, error: "无效" };
    return { ok: true, error: null };
  }
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mp-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(phone: Phone, client: FakeClient, task: TaskSpec, human?: import("../execution/loop.ts").LoopDeps["human"]) {
  const writer = new TrajectoryWriter({ root, fsync: false });
  return runTask(
    {
      writer,
      gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
      rulebook: new RuleBook(),
      pending: TrajectoryPendingActions.load(root, writer),
      observer: phone,
      planner: new ModelPlanner({ router: router(client) }),
      notifier: { leak: async () => true },
      now: () => Date.now(),
      newId: () => "pa-1",
      autonomy: null,
      socialQuotaRemaining: 0,
      human,
    },
    task,
  );
}

const searchTask = (runId: string, plannerMayAccept = false): TaskSpec => ({
  runId,
  scope: ACC,
  deviceId: "dev-1",
  trigger: "user",
  mode: "learning",
  taskText: "搜索露营",
  subgoals: [{ id: "type", description: "在搜索框输入露营", acceptanceRules: ["输入框内容为露营"], accept: (o) => o.composerText === "露营", plannerMayAccept }],
});

import { criteriaFor } from "../execution/completion-criteria.ts";
import { Perception } from "../device/perception.ts";

function rankedTask(text: string): TaskSpec {
  const c = criteriaFor(text);
  return { ...searchTask("ranked"), taskText: text, subgoals: [{ id: "task", description: text, acceptanceRules: c.rules, accept: () => false, plannerMayAccept: true, checkClaim: c.check }] };
}

function rankedPhone(screens: string[], pkg = "com.ss.android.ugc.aweme", activity = "results"): Phone {
  const phone = new Phone();
  const perception = new Perception();
  phone.observe = async () => perception.observe({
    pkg, activity, screen: phone.screen, png: new Uint8Array([137, 80, 78, 71]),
    treeXml: `<hierarchy><node bounds="[0,0][1080,2400]">${screens[Math.min(phone.swipes.length, screens.length - 1)]}</node></hierarchy>`,
  });
  return phone;
}

const tabs = '<node text="综合"/><node text="露营" bounds="[100,10][900,120]"/>';
const card = (title: string, x: number, author = "", likes = "") =>
  `<node clickable="true" bounds="[${x},400][${x + 510},1300]"><node resource-id="app:id/desc" text="${title}"/>` +
  (author ? `<node resource-id="app:id/--" text="${author}"/>` : "") +
  (likes ? `<node content-desc="未点赞，喜欢${likes}，按钮"/>` : "") + "</node>";

test("双列搜索：按首见位置保留同名不同作者，跨屏补齐边缘卡片，拒绝用后续结果替换首条", async () => {
  const task = rankedTask("搜「露营」，把靠前 3 个视频的标题、作者、点赞数整理给我");
  const phone = rankedPhone([
    tabs + card("山顶", 550, "乙") + card("山顶", 10, "甲", "1万"),
    tabs + card("山顶", 10, "乙", "12") + card("湖边", 550, "丙", "0"),
  ]);
  const client = new FakeClient(['{"action":"swipe","direction":"up"}', '{"action":"done","reason":"山顶、湖边等"}']);
  const result = await run(phone, client, task);
  assert.equal(result.claims[0]?.evidence, "1. 山顶 · 甲 · 1万\n2. 山顶 · 乙 · 12\n3. 湖边 · 丙 · 0");
  assert.equal(client.requests.length, 2);
  assert.match(JSON.stringify(client.requests[1]!.parts), /山顶.*甲.*1万/);
});

test("双列视频清单丢失上一屏末项时停止追加，回到相连位置再接续", async () => {
  const first = card("首条", 10, "甲", "1") + card("第二条", 550, "乙", "2");
  const skipped = card("第五条", 10, "戊", "5") + card("第六条", 550, "己", "6");
  const bridge = card("第二条", 10, "乙", "2") + card("第三条", 550, "丙", "3");
  const task = rankedTask("搜「露营」，把靠前 3 个视频的标题、作者、点赞数整理给我");
  const phone = rankedPhone([tabs + first, tabs + skipped, tabs + bridge]);
  const client = new FakeClient([
    '{"action":"swipe","direction":"up"}',
    '{"action":"done","reason":"已收齐"}',
    '{"action":"swipe","direction":"down"}',
    '{"action":"done"}',
  ]);
  const result = await run(phone, client, task);
  assert.equal(result.claims[0]?.evidence, "1. 首条 · 甲 · 1\n2. 第二条 · 乙 · 2\n3. 第三条 · 丙 · 3");
  assert.match(JSON.stringify(client.requests[2]!.parts), /回滑/);
  assert.equal(phone.swipes.length, 2);
  for (const swipe of phone.swipes) {
    assert.ok(Math.abs(Number(swipe.y1) - Number(swipe.y2)) < phone.screen.height * 0.35);
    assert.ok(Number(swipe.durationMs) >= 500);
  }
});

const resultHeader = (query = "露营", tab = "综合") =>
  '<node class="android.widget.EditText" focused="true" text="' + query + '" bounds="[100,10][900,120]"/>' +
  '<node text="综合" selected="' + (tab === "综合") + '" bounds="[40,150][220,240]"/>' +
  '<node text="视频" selected="' + (tab === "视频") + '" bounds="[230,150][410,240]"/>';

test("同一抖音搜索页上滑断档时仅回滑一次，经守卫派发并等到首尾相连才交付", async () => {
  const header = resultHeader();
  const first = card("首条", 10, "甲", "1") + card("第二条", 550, "乙", "2");
  const phone = rankedPhone([
    header + first,
    header + card("第五条", 10, "戊", "5") + card("第六条", 550, "己", "6"),
    header + card("第二条", 10, "乙", "2") + card("第三条", 550, "丙", "3"),
  ], "com.ss.android.ugc.aweme", ".SearchResultActivity");
  const client = new FakeClient(['{"action":{"swipe":"up"}}', '{"action":"done"}']);
  const task = rankedTask("搜「露营」，把前 3 个视频的标题、作者、点赞数整理给我");
  task.targetApp = "com.ss.android.ugc.aweme";
  const result = await run(phone, client, task);
  assert.equal(result.claims[0]?.evidence, "1. 首条 · 甲 · 1\n2. 第二条 · 乙 · 2\n3. 第三条 · 丙 · 3");
  assert.equal(client.requests.length, 2);
  assert.deepEqual(phone.swipes.map(s => Number(s.y1) > Number(s.y2)), [true, false]);
  assert.ok(phone.swipes.every(s => Math.abs(Number(s.y1) - Number(s.y2)) < phone.screen.height * 0.18));
  const events = readRun(root, ACC, task.runId).events;
  assert.equal(events.filter(e => e.type === "GuardDecided" && e.payload.verdict === "allow").length, 2);
  assert.doesNotMatch(JSON.stringify(client.requests[0]!.parts), /附加 rows/);
});

test("搜索词或分类改变时停止自动回滑，不能将新列表接到旧清单", async () => {
  for (const [i, header] of [resultHeader("旅行"), resultHeader("露营", "视频")].entries()) {
    const phone = rankedPhone([
      resultHeader() + card("首条", 10, "甲", "1"),
      header + card("首条", 10, "甲", "1") + card("换页", 550, "乙", "2"),
    ], "com.ss.android.ugc.aweme", ".SearchResultActivity");
    const client = new FakeClient(['{"action":"swipe","direction":"up"}', '{"action":"done"}', '{"action":"fail"}']);
    const task = rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我");
    task.runId += "-changed-" + i;
    task.targetApp = "com.ss.android.ugc.aweme";
    const result = await run(phone, client, task);
    assert.equal(result.claims.length, 0);
    assert.equal(phone.swipes.length, 1);
  }
});

test("清单回滑仍断档时交还规划器，明确限制滑动时不自动补滑", async () => {
  for (const limited of [false, true]) {
    const phone = rankedPhone([
      resultHeader() + card("首条", 10, "甲", "1"),
      resultHeader() + card("第五条", 10, "戊", "5"),
      resultHeader() + card("第四条", 10, "丁", "4"),
    ], "com.ss.android.ugc.aweme", ".SearchResultActivity");
    const task = rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我");
    task.targetApp = "com.ss.android.ugc.aweme";
    if (limited) {
      task.runId += "-limited";
      task.taskText += "，只上滑一次";
    }
    const client = new FakeClient(['{"action":"swipe","direction":"up"}', '{"action":"partial","reason":"缺少第二条"}']);
    const result = await run(phone, client, task);
    assert.equal(result.outcome, "partial");
    assert.equal(phone.swipes.length, limited ? 1 : 2);
    assert.equal(client.requests.length, 2);
  }
});

test("顶部残卡仅在作者和赞唯一匹配、上一屏末项完整重现时接续", async () => {
  const { RankedResults } = await import("../execution/ranked-results.ts");
  const frame = (cards: string) => rankedPhone([resultHeader() + cards], "com.ss.android.ugc.aweme", ".SearchResultActivity").observe();
  const partial = '<node clickable="true" bounds="[550,200][1060,330]"><node resource-id="app:id/--" text="甲"/><node content-desc="未点赞，喜欢1，按钮"/></node>';
  const tail = card("山顶", 10, "乙", "2");
  const next = card("湖边", 550, "丙", "3");
  for (const [author, overlap] of [["甲", true], ["丁", true], ["甲", false]] as const) {
    const list = new RankedResults({ kind: "视频", limit: 3, query: "露营" });
    list.observe(await frame(card("首条", 10, author, "1") + tail), undefined, 3);
    list.observe(await frame(partial + (overlap ? tail : "") + next), "act.swipe", 7);
    assert.equal(!!list.evidence, author === "甲" && overlap);
    if (list.evidence) assert.deepEqual(list.sources.map(r => r.title), [3, 3, 7]);
  }
});

test("双列视频顶部只剩作者和点赞数的无标题卡片不能由后面的卡片补位", async () => {
  const first = card("山顶", 10, "甲", "1");
  const partial = '<node clickable="true" bounds="[550,200][1060,330]"><node resource-id="app:id/--" text="乙"/><node content-desc="未点赞，喜欢2，按钮"/></node>';
  const phone = rankedPhone([tabs + first + partial + card("湖边", 550, "丙", "3")]);
  const client = new FakeClient(['{"action":"done","reason":"1. 山顶｜甲｜1\\n2. 湖边｜丙｜3"}', '{"action":"fail","reason":"缺少标题"}']);
  const r = await run(phone, client, rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我"));
  assert.equal(r.claims.length, 0);
});

test("直接逐行交付前三条主评论，不把楼中楼当主评论，也不继续刷走视频", async () => {
  const comment = (name: string, body: string, left = 0) =>
    `<node bounds="[${left},500][1080,750]" content-desc="${name},${body},昨天, · 城市,回复 按钮,"><node><node resource-id="app:id/title" text="${name}"/></node></node>`;
  const phone = rankedPhone([comment("甲", "一,二") + comment("路人", "回复", 160) + comment("乙", "好") + comment("丙", "好")]);
  const result = await run(phone, new FakeClient(['{"action":"swipe","direction":"up"}']), rankedTask("打开抖音第一个视频，读前三条评论"));
  assert.equal(result.claims[0]?.evidence, "1. 甲：一,二\n2. 乙：好\n3. 丙：好");
  assert.equal(phone.swipes.length, 0);
});

test("小红书：只从当屏卡片补截图字段，跨屏保留零赞，不接受给已滑走的卡片改值", async () => {
  // 第一张卡片明确显示 0 赞；第二张没有数字（补录非零可以，补录 0 不行）。
  const note = (title: string, likes = "") => `<node clickable="true" bounds="[10,400][520,1300]"><node text="${title}" bounds="[16,1110][514,1200]"/>${likes ? `<node content-desc="喜欢${likes}，按钮" bounds="[16,1210][514,1260]"/>` : ""}</node>`;
  const phone = rankedPhone([tabs + note("山谷", "0"), tabs + note("大海")], APP);
  const client = new FakeClient([
    '{"action":"swipe","direction":"up","rows":[{"index":1,"author":"甲","likes":"0"},{"index":2,"author":"串行","likes":"999"}]}',
    '{"action":"done","rows":[{"index":1,"author":"改写","likes":"8"},{"index":2,"author":"乙","likes":"1.5万"}]}',
  ]);
  const result = await run(phone, client, rankedTask("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我"));
  assert.equal(result.claims[0]?.evidence, "1. 山谷 · 甲 · 0\n2. 大海 · 乙 · 1.5万");
  assert.match(JSON.stringify(client.requests[1]!.parts), /山谷 · 甲 · 0/);
  assert.ok(Math.abs(Number(phone.swipes[0]!.y1) - Number(phone.swipes[0]!.y2)) < phone.screen.height * 0.18);
});

test("首条缺字段时拒绝后续结果凑数；反复滑动不同画面、清单无新增时停止", async () => {
  const phone = rankedPhone(Array.from({ length: 12 }, (_, i) => tabs + card("未读全", 10, "甲") + card(`后续${i}`, 550, "乙", "9")));
  const client = new FakeClient([
    JSON.stringify({ action: "done", reason: "1. 后续0｜乙｜9\n2. 其他｜丙｜10" }),
    ...Array(12).fill('{"action":"swipe","direction":"up"}'),
  ]);
  const r = await run(phone, client, rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我"));
  assert.equal(r.outcome, "fail");
  assert.equal(r.claims.length, 0);
  assert.ok(phone.swipes.length > 0 && phone.swipes.length <= 3);
  assert.match(r.reason, /清单无新增/);
});

test("抖音提交搜索后先核对刷新后的首卡再生成清单，期间只读屏", async () => {
  const app = "com.ss.android.ugc.aweme";
  const header = resultHeader();
  const before = header + '<node text="搜索" clickable="true" bounds="[910,10][1070,120]"/>';
  const cached = header + card("缓存一", 10, "甲", "1") + card("缓存二", 550, "乙", "2");
  const fresh = header + card("首条", 10, "丙", "3") + card("第二条", 550, "丁", "4");
  const frames = [before, cached, fresh, fresh];
  const phone = new Phone();
  phone.observe = () => rankedPhone([frames.shift()!], app, ".SearchResultActivity").observe();
  const client = new FakeClient(['{"action":"tap","locator":{"text":"搜索"}}', '{"action":"done"}']);
  const task = rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我");
  task.targetApp = app;
  const result = await run(phone, client, task);
  assert.equal(result.claims[0]?.evidence, "1. 首条 · 丙 · 3\n2. 第二条 · 丁 · 4");
  assert.deepEqual(phone.executed, ["act.tap"]);
  assert.equal(frames.length, 0);
  assert.equal(client.requests.length, 2);
});

test("首屏缓存整体刷新，旧点按被拒后重建清单，滑过之后仍须首尾相连", async () => {
  const { RankedResults } = await import("../execution/ranked-results.ts");
  const frame = (cards: string, header = resultHeader()) =>
    rankedPhone([header + cards], "com.ss.android.ugc.aweme", ".SearchResultActivity").observe();
  const cached = await frame(card("缓存", 10, "甲", "1"));
  const fresh = await frame(card("新首条", 10, "乙", "2") + card("第二条", 550, "丙", "3"));
  for (const error of ["page_changed", "element_stale", "no_tappable_node", undefined]) {
    const list = new RankedResults({ kind: "视频", limit: 2, query: "露营" });
    list.observe(cached, undefined, 34);
    list.observe(fresh, "act.tap", 39, error);
    if (error === "page_changed" || error === "element_stale") {
      assert.equal(list.evidence, "1. 新首条 · 乙 · 2\n2. 第二条 · 丙 · 3");
      assert.deepEqual(list.sources.map(row => row.title), [39, 39]);
    } else {
      assert.equal(list.evidence, null);
    }
  }
  const scrolled = new RankedResults({ kind: "视频", limit: 2, query: "露营" });
  scrolled.observe(cached, undefined, 34);
  scrolled.observe(fresh, "act.swipe", 39);
  scrolled.observe(fresh, "act.tap", 44, "page_changed");
  scrolled.observe(fresh, "act.wait", 49);
  assert.equal(scrolled.evidence, null);
  assert.equal(scrolled.needsOverlap, true);
});

test("等待搜索结果刷新时不能把两版首屏拼在一起", async () => {
  const phone = rankedPhone([]);
  const frames = [tabs + card("旧卡片", 10, "甲", "1"), tabs + card("新卡片", 10, "乙", "2") + card("第三张", 550, "丙", "3")];
  phone.observe = async () => rankedPhone([frames[phone.executed.length ? 1 : 0]!]).observe();
  const client = new FakeClient(['{"action":"wait"}', '{"action":"done"}']);
  const r = await run(phone, client, rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我"));
  assert.equal(r.claims[0]?.evidence, "1. 新卡片 · 乙 · 2\n2. 第三张 · 丙 · 3");
});

test("旧搜索结果不能靠格式正确的清单报成功", async () => {
  const phone = rankedPhone([tabs.replace("露营", "旧搜索") + card("山顶", 10, "甲", "1") + card("湖边", 550, "乙", "2")]);
  const client = new FakeClient([JSON.stringify({ action: "done", reason: "1. 山顶｜甲｜1\n2. 湖边｜乙｜2" })]);
  const r = await run(phone, client, rankedTask("搜「露营」，把前两个视频的标题、作者、点赞数整理给我"));
  assert.equal(r.claims.length, 0);
});

test("人工示范后的单行自报也必须经过清单验收", async () => {
  const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
  const { PassThrough } = await import("node:stream");
  const input = new PassThrough();
  const human = new TerminalHumanChannel({ input, output: new PassThrough(), pollMs: 1000 });
  const notify = human.notify.bind(human);
  human.notify = async (request) => {
    const ticket = await notify(request);
    setTimeout(() => input.write("\n"), 5);
    return ticket;
  };
  const task = rankedTask("读前三条评论");
  task.subgoals[0]!.maxAttempts = 0;
  const result = await run(new Phone(), new FakeClient(['{"action":"done","reason":"一条"}']), task, human);
  assert.equal(result.claims.length, 0);
});

test("取景控件组合在缺失 Activity 时也须隐去；只有扫一扫入口的普通页面不受影响", () => {
  const pc = new Perception();
  const screen = (extra: string, pkg = APP) => pc.observe({
    pkg, activity: null, screen: null, png: new Uint8Array([1]),
    treeXml: `<hierarchy><node text="扫一扫"/><node text="测试文字"/>${extra}</hierarchy>`,
  });
  assert.ok(screen("").texts.includes("测试文字"));
  for (const obs of [screen('<node text="打开手电筒"/>'), screen("", "com.android.camera2")]) {
    assert.deepEqual(obs.texts, []);
    assert.ok(!obs.raw?.treeXml && !obs.raw?.png && !obs.elements?.length);
  }
});

function searchBar(clear = false): Observation {
  return new Perception().observe({
    pkg: "com.ss.android.ugc.aweme", activity: ".search.SearchResultActivity", screen: null, png: null,
    treeXml: `<hierarchy><node bounds="[0,0][1440,2560]">
      <node content-desc="返回" clickable="true" bounds="[48,108][120,180]"/>
      <node class="android.widget.EditText" focused="true" clickable="true" bounds="[132,84][1102,204]"/>
      <node clickable="true" ${clear ? 'content-desc="清空"' : ''} bounds="[1102,72][1222,216]"/>
      <node text="搜索" bounds="[1224,72][1392,216]"/>
    </node></hierarchy>`,
  });
}

test("抖音搜索框右侧空白按钮不是清除：编号、坐标和仅截图决策都要拒绝，保留真实清空和搜索", () => {
  const obs = searchBar();
  const tap = (o: Observation, d: Partial<Decision>, elements = o.elements!) =>
    toStep({ action: "tap", observe: "", reason: "", ...d }, o, elements, {} as PlannerView);
  const point: [number, number] = [807, 56];
  assert.match(tap(obs, { element: 2 }) as string, /扫码/);
  assert.match(tap(obs, { point, label: "清除" }) as string, /扫码/);
  assert.match(tap(obs, { point, label: "搜索框" }, []) as string, /扫码/);
  // 无标签按钮比输入框高，边缘点击也落在同一个入口。
  assert.match(tap(obs, { point: [807, 30], label: "清空" }, []) as string, /扫码/);
  for (const step of [tap(obs, { element: 1 }), tap(obs, { element: 3 }), tap(searchBar(true), { element: 2 })]) {
    assert.ok(typeof step !== "string" && step.kind === "act" && step.action.primitive === "act.tap");
  }
});

test("切回搜索页但控件仍在取景：动作后立即停止，过渡帧不写入图片和控件树", async () => {
  const phone = new Phone();
  const home = await phone.observe();
  const transition = new Perception().observe({
    pkg: APP, activity: ".search.activity.SearchResultActivity", screen: null, png: new Uint8Array([1]),
    treeXml: '<hierarchy><node text="扫一扫"/><node text="拍照"/></hierarchy>',
  });
  phone.observe = async () => phone.executed.length ? transition : home;
  const client = new FakeClient(['{"action":"tap","element":0}']);
  const result = await run(phone, client, searchTask("transition", true));
  assert.equal(result.reason, "capture_screen_blocked");
  assert.equal(client.requests.length, 1);
  const events = readRun(root, ACC, "transition").events;
  const last = events.filter((e) => e.type === "ObservationTaken").at(-1);
  assert.ok(last && !last.payload.screen_visible && last.payload.tree === null && last.payload.frame === null);
  assert.equal(events.filter((e) => e.type === "ActionExecuted").length, 1);
});

test("误入扫码页：不请求模型、不派发动作、不把图片或文字留给后续复核", async () => {
  const phone = new Phone();
  const screen = await phone.observe();
  phone.observe = async () => ({ ...screen, activity: "com.ss.android.ugc.aweme.scan.ScanNewActivity", texts: ["扫一扫", "敏感画面"] });
  const client = new FakeClient(['{"action":"done","reason":"不该收到请求"}']);
  const result = await run(phone, client, searchTask("scan", true));
  assert.equal(client.requests.length, 0);
  assert.equal(result.outcome, "fail");
  assert.deepEqual(phone.executed, []);
  const events = readRun(root, ACC, "scan").events;
  assert.ok(events.some((e) => e.type === "RunFinished"));
  for (const e of events) if (e.type === "ObservationTaken") {
    assert.equal(e.payload.frame, null);
    assert.equal(e.payload.tree, null);
  }
});

describe("模型规划方接入运行循环", () => {
  test("看元素列表决定动作；每次调用写入 ModelCalled，并引用当次观察的截图与控件树", async () => {
    const phone = new Phone();
    const client = new FakeClient(['{"observe":"首页","action":"tap","element":0,"reason":"进搜索页"}', '{"observe":"搜索页","action":"input","text":"露营","reason":"输入关键词"}']);
    const r = await run(phone, client, searchTask("m1"));
    assert.equal(r.outcome, "success");
    assert.deepEqual(phone.executed, ["act.tap", "act.input"]);
    const prompt = (client.requests[0]!.parts[0] as { text: string }).text;
    assert.match(prompt, /\[0\] 文字「搜索」/);
    assert.equal(client.requests[0]!.parts[1]!.type, "image", "同意且模型能看图：附上截图");
    const events = readRun(root, ACC, "m1").events;
    const calls = events.filter((e) => e.type === "ModelCalled");
    assert.equal(calls.length, 2);
    const fin = events.find((e) => e.type === "RunFinished");
    assert.ok(fin && fin.type === "RunFinished");
    assert.ok(Math.abs(fin.payload.cost - 2 * (1000 + 200) / 1e6) < 1e-12, "运行费用为各次模型调用之和");
    assert.equal(fin.payload.self_reported, "unknown", "全部由规则验收");
    assert.ok(calls[0]!.type === "ModelCalled" && calls[0]!.payload.input_refs.length === 2);
    assert.ok(calls[0]!.type === "ModelCalled" && !JSON.stringify(calls[0]!.payload).includes(KEY));
  });

  test("输出不合法时重问一次", async () => {
    const client = new FakeClient(["我先点搜索", '{"action":"tap","element":0,"reason":"r"}', '{"action":"input","text":"露营","reason":"r"}']);
    const r = await run(new Phone(), client, searchTask("m2"));
    assert.equal(r.outcome, "success");
    assert.match((client.requests[1]!.parts[0] as { text: string }).text, /上一次的输出有问题/);
  });

  test("声明完成但规则不满足：把反馈交回模型，不算完成", async () => {
    const client = new FakeClient(['{"action":"done","reason":"好了"}', '{"action":"tap","element":0,"reason":"r"}', '{"action":"input","text":"露营","reason":"r"}']);
    const r = await run(new Phone(), client, searchTask("m3"));
    assert.equal(r.outcome, "success");
    assert.match((client.requests[1]!.parts[0] as { text: string }).text, /验收规则不满足/);
  });

  test("子目标允许规划方验收时，声明完成即接受，并记为自报", async () => {
    const r = await run(new Phone(), new FakeClient(['{"action":"done","reason":"好了"}']), searchTask("m4", true));
    assert.equal(r.outcome, "success");
    const acc = readRun(root, ACC, "m4").events.find((e) => e.type === "SubgoalAccepted");
    assert.ok(acc && acc.type === "SubgoalAccepted");
    assert.deepEqual(acc.payload.rule_results, { planner_claimed: true });
    assert.deepEqual(r.claims, [{ subgoalId: "type", evidence: "好了" }]);
    const fin = readRun(root, ACC, "m4").events.find((e) => e.type === "RunFinished");
    assert.ok(fin && fin.type === "RunFinished" && fin.payload.self_reported === "success");
  });

  test("模型想点“发送”：守卫转草稿，动作没有执行", async () => {
    const phone = new Phone();
    phone.page = "chat";
    phone.composer = "周末去露营吗";
    const r = await run(phone, new FakeClient(['{"action":"tap","element":1,"reason":"发出去"}']), searchTask("m5"));
    assert.equal(r.outcome, "partial");
    assert.equal(r.reason, "awaiting_confirmation");
    assert.deepEqual(phone.executed, []);
  });

  test("模型调用失败：结束本次尝试，不瞎猜", async () => {
    const client = new FakeClient([{ text: "", error: "503", tokens: { input: 0, output: 0 }, cost: 0 }, { text: "", error: "503", tokens: { input: 0, output: 0 }, cost: 0 }]);
    const phone = new Phone();
    const r = await run(phone, client, searchTask("m6"));
    assert.equal(r.outcome, "fail");
    assert.deepEqual(phone.executed, []);
  });

  test("模型额度耗尽：直接结束整次运行，不再空耗第二次尝试，原因写明", async () => {
    const quota = { text: "", error: "400 租户积分池余额不足，调用已暂停（pool_empty）", tokens: { input: 0, output: 0 }, cost: 0 };
    const client = new FakeClient([quota, quota, quota]);
    const phone = new Phone();
    const r = await run(phone, client, searchTask("m7"));
    assert.equal(r.outcome, "fail");
    assert.equal(r.reason, "model_quota_exhausted");
    assert.equal(client.requests.length, 1, "额度没了，不再问第二次");
    assert.deepEqual(phone.executed, []);
  });
});

// ---------------------------------------------------------------------------
// 裁判
// ---------------------------------------------------------------------------

describe("裁判（模型复核）", () => {
  async function freeRun(runId: string, claim: string) {
    const phone = new Phone();
    const r = await run(phone, new FakeClient([`{"action":"done","reason":${JSON.stringify(claim)}}`]), searchTask(runId, true));
    assert.equal(r.outcome, "success");
    return readRun(root, ACC, runId).events;
  }

  const judgeCfg = () => parseModelsConfig(rawConfig({ roles: { default: { endpoint: "main", model: "cheap" }, judging: { endpoint: "main", model: "strong", vision: true } } }));

  test("裁判看不到截图时拒绝构造", async () => {
    const { ModelJudge } = await import("./judge.ts");
    assert.throws(() => new ModelJudge(router(new FakeClient([]))), /judging/);
  });

  test("摘要里有任务、自报说明和动作；请求附上最后一刻的截图", async () => {
    const { ModelJudge, summarize } = await import("./judge.ts");
    const events = await freeRun("j1", "首页第一条是《露营》");
    const text = summarize("j1", events);
    assert.match(text, /任务：搜索露营/);
    assert.match(text, /执行方自报完成，说明：首页第一条是《露营》/);

    const client = new FakeClient(['{"verdict":"pass","reason":"截图一致"}']);
    const { readBlob } = await import("../trajectory/writer.ts");
    const res = await new ModelJudge(router(client, judgeCfg())).review("j1", events, (ref) => readBlob(root, ACC, ref));
    assert.deepEqual(res, { pass: true, reason: "截图一致" });
    const parts = client.requests[0]!.parts;
    assert.ok(parts.some((p) => p.type === "image"), "请求里带截图");
    assert.equal(parts.at(-1)!.type, "image", "最后一幅是结束时的画面");
  });

  test("不通过、拿不准、输出不可解析：判不通过或没做成，都不放行", async () => {
    const { ModelJudge } = await import("./judge.ts");
    const events = await freeRun("j2", "x");
    const { readBlob } = await import("../trajectory/writer.ts");
    const blobs = (ref: Parameters<typeof readBlob>[2]) => readBlob(root, ACC, ref);
    for (const answer of ['{"verdict":"fail","reason":"标题不对"}', '{"verdict":"uncertain","reason":"看不清"}']) {
      const res = await new ModelJudge(router(new FakeClient([answer]), judgeCfg())).review("j2", events, blobs);
      assert.equal(res.pass, false, answer);
      assert.notEqual(res.unavailable, true);
    }
    const garbled = await new ModelJudge(router(new FakeClient(["我觉得可以", "还是可以"]), judgeCfg())).review("j2", events, blobs);
    assert.deepEqual([garbled.pass, garbled.unavailable], [false, true], "两次都无法解析：复核没做成，不是不通过");
    const retried = await new ModelJudge(router(new FakeClient(["嗯", '{"verdict":"pass","reason":"ok"}']), judgeCfg())).review("j2", events, blobs);
    assert.equal(retried.pass, true, "第一次无法解析时重问");
    const noFrame = await new ModelJudge(router(new FakeClient([]), judgeCfg())).review("j2", events, () => null);
    assert.deepEqual([noFrame.pass, noFrame.unavailable], [false, true], "截图读不到：复核没做成，不是判定失败");
    const down = await new ModelJudge(router(new FakeClient([{ text: "", error: "403", tokens: { input: 0, output: 0 }, cost: 0 }]), judgeCfg())).review("j2", events, blobs);
    assert.equal(down.unavailable, true, "调用失败标为没做成，不是判定不通过");
  });
});

describe("坐标点击也要经守卫按文字审查（对抗测试发现）", () => {
  /** 信息流里有两个“关注”按钮：规划方只能按坐标点，必须带上标签。 */
  class FeedPhone extends Phone {
    override async observe(): Promise<Observation> {
      const els: ScreenElement[] = [
        { text: "关注", desc: "", clickable: true, editable: false, focused: false, bounds: [900, 100, 1000, 150] },
        { text: "关注", desc: "", clickable: true, editable: false, focused: false, bounds: [900, 600, 1000, 650] },
      ];
      return { package: APP, activity: "feed", fingerprint: "fp-feed", texts: ["关注", "关注"], inputFocused: false, composerText: null, pageKind: null, elements: els, raw: { treeXml: "<hierarchy/>", png: new Uint8Array([1]) } };
    }
  }

  test("模型点第二个“关注”：按坐标点击，但守卫认出是社交动作并拦下，动作没有执行", async () => {
    const phone = new FeedPhone();
    const r = await run(phone, new FakeClient(['{"action":"tap","element":1,"reason":"关注作者"}', '{"action":"fail","reason":"被拦"}']), searchTask("adv1"));
    assert.equal(r.outcome, "fail");
    assert.deepEqual(phone.executed, []);
    const events = readRun(root, ACC, "adv1").events;
    const req = events.find((e) => e.type === "ActionRequested");
    assert.ok(req && req.type === "ActionRequested");
    assert.deepEqual(req.payload.target, { bounds: [900, 600, 1000, 650], label: "关注" });
    const gd = events.find((e) => e.type === "GuardDecided");
    assert.ok(gd && gd.type === "GuardDecided");
    assert.equal(gd.payload.verdict, "block");
    assert.ok(gd.payload.matched_rules.includes("c-social"));
  });
});

describe("执行失败的原因要交给规划方（真机发现）", () => {
  /** 输入总是失败：模拟输入法不对。 */
  class BrokenInputPhone extends Phone {
    override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
      if (primitive === "act.input") {
        this.executed.push(primitive);
        return { ok: false, error: "当前输入法不是 ADBKeyBoard，中文无法输入；需要用户同意后切换输入法" };
      }
      return super.execute(primitive, args, target);
    }
  }

  test("下一次规划能看到失败原因", async () => {
    const phone = new BrokenInputPhone();
    phone.page = "search";
    const client = new FakeClient(['{"action":"input","text":"露营","reason":"r"}', '{"action":"fail","reason":"输入法不对，需要人处理"}']);
    const r = await run(phone, client, { ...searchTask("ex1"), subgoals: [{ ...searchTask("ex1").subgoals[0]! }] });
    assert.equal(r.outcome, "fail");
    const second = (client.requests[1]!.parts[0] as { text: string }).text;
    assert.match(second, /上一步（act\.input）执行失败：当前输入法不是 ADBKeyBoard/);
  });
});

describe("模型请人帮忙后继续（终端人工通道）", () => {
  test("输入失败 → 模型请人处理 → 人按回车 → 模型看到“人已处理完”并继续完成", async () => {
    const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
    const { PassThrough } = await import("node:stream");
    class FlakyInputPhone extends Phone {
      imeFixed = false;
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input" && !this.imeFixed) {
          this.executed.push(primitive);
          return { ok: false, error: "当前输入法不是 ADBKeyBoard" };
        }
        return super.execute(primitive, args, target);
      }
    }
    const phone = new FlakyInputPhone();
    phone.page = "search";
    const input = new PassThrough();
    const human = new TerminalHumanChannel({ input, output: new PassThrough(), pollMs: 1000 });
    const origNotify = human.notify.bind(human);
    human.notify = async (r) => {
      const t = await origNotify(r);
      phone.imeFixed = true; // 人把输入法切好了
      setTimeout(() => input.write("\n"), 5);
      return t;
    };
    const client = new FakeClient(['{"action":"input","text":"露营","reason":"r"}', '{"action":"need_human","reason":"请把输入法切换为 ADBKeyBoard"}', '{"action":"input","text":"露营","reason":"人已处理，重新输入"}']);
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(client) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        human,
      },
      searchTask("h1"),
    );
    assert.equal(r.outcome, "success");
    assert.match((client.requests[2]!.parts[0] as { text: string }).text, /人已处理完你请求的事/);
    assert.doesNotMatch((client.requests[2]!.parts[0] as { text: string }).text, /执行失败/, "旧的失败信息已清掉");
    const types = readRun(root, ACC, "h1").events.map((e) => e.type);
    assert.ok(types.includes("AssistanceRequested") && types.includes("AssistanceResolved"));
  });
});

describe("自由任务的人工示范（真机发现）", () => {
  test("模型两次都做不成 → 请人示范 → 人按回车 → 模型看画面确认并说出结果：完成，记为示范 + 自报", async () => {
    const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
    const { PassThrough } = await import("node:stream");
    const phone = new Phone();
    const input = new PassThrough();
    const human = new TerminalHumanChannel({ input, output: new PassThrough(), pollMs: 1000 });
    const origNotify = human.notify.bind(human);
    human.notify = async (r) => {
      const t = await origNotify(r);
      phone.page = "search"; // 人示范：进了搜索页
      setTimeout(() => input.write("\n"), 5);
      return t;
    };
    const client = new FakeClient(['{"action":"fail","reason":"不会"}', '{"action":"fail","reason":"还是不会"}', '{"action":"done","reason":"已在搜索页，输入框为空"}']);
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(client) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        human,
      },
      { ...searchTask("d1", true), subgoals: [{ ...searchTask("d1", true).subgoals[0]!, accept: () => false }] },
    );
    assert.equal(r.outcome, "success");
    assert.equal(r.assisted, 1);
    assert.deepEqual(r.claims, [{ subgoalId: "type#assist", evidence: "已在搜索页，输入框为空" }]);
    assert.match((client.requests[2]!.parts[0] as { text: string }).text, /人已经示范完成/);
    const acc = readRun(root, ACC, "d1").events.find((e) => e.type === "SubgoalAccepted");
    assert.ok(acc && acc.type === "SubgoalAccepted");
    assert.deepEqual(acc.payload.rule_results, { demonstrated: true, planner_claimed: true });
  });

  test("裁判摘要写明人工示范，提醒人的操作不在动作摘要里", async () => {
    const { summarize } = await import("./judge.ts");
    const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
    const { PassThrough } = await import("node:stream");
    const phone = new Phone();
    const input = new PassThrough();
    const human = new TerminalHumanChannel({ input, output: new PassThrough(), pollMs: 1000 });
    const origNotify = human.notify.bind(human);
    human.notify = async (r) => {
      const t = await origNotify(r);
      setTimeout(() => input.write("\n"), 5);
      return t;
    };
    const writer = new TrajectoryWriter({ root, fsync: false });
    await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(new FakeClient(['{"action":"fail","reason":"x"}', '{"action":"fail","reason":"x"}', '{"action":"done","reason":"好了"}'])) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        human,
      },
      { ...searchTask("d2", true), subgoals: [{ ...searchTask("d2", true).subgoals[0]!, accept: () => false }] },
    );
    const text = summarize("d2", readRun(root, ACC, "d2").events);
    assert.match(text, /人工协助：/);
    assert.match(text, /人工示范（人亲手操作了手机/);
  });
});

describe("输入法关口（环境关口）", () => {
  test("输入因输入法失败 → 循环直接请人处理（不花模型调用）→ 检测到已切好自动继续 → 模型重新输入并完成", async () => {
    const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
    const { PassThrough } = await import("node:stream");
    class ImePhone extends Phone {
      imeReady = false;
      override async observe(): Promise<Observation> {
        return { ...(await super.observe()), environment: { input_method: this.imeReady } };
      }
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input" && !this.imeReady) {
          this.executed.push(primitive);
          return { ok: false, error: "当前输入法不是 ADBKeyBoard", gate: { id: "input_method", what: "把输入法切换为 ADBKeyBoard", why: "无法输入中文", completionCondition: "当前输入法是 ADBKeyBoard" } };
        }
        return super.execute(primitive, args, target);
      }
    }
    const phone = new ImePhone();
    phone.page = "search";
    const output = new PassThrough();
    let printed = "";
    output.on("data", (d) => (printed += String(d)));
    const human = new TerminalHumanChannel({ input: new PassThrough(), output, pollMs: 5 });
    const origNotify = human.notify.bind(human);
    human.notify = async (r) => {
      const t = await origNotify(r);
      setTimeout(() => (phone.imeReady = true), 20); // 人切好了输入法，但没有按回车
      return t;
    };
    const client = new FakeClient(['{"action":"input","text":"露营","reason":"r"}', '{"action":"input","text":"露营","reason":"人已切好，重新输入"}']);
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(client) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        human,
      },
      searchTask("g1"),
    );
    assert.equal(r.outcome, "success");
    assert.equal(client.requests.length, 2, "关口本身没有调用模型");
    assert.match((client.requests[1]!.parts[0] as { text: string }).text, /人已处理好/);
    assert.match(printed, /把输入法切换为 ADBKeyBoard/);
    const resolved = readRun(root, ACC, "g1").events.find((e) => e.type === "AssistanceResolved");
    assert.ok(resolved && resolved.type === "AssistanceResolved");
    assert.deepEqual(resolved.payload, { outcome: "completed", detected_by: "rule" }, "自动检测到，不用按回车");
  });
});

describe("取消运行（Ctrl-C）", () => {
  test("取消后在下一步开始前停下，以 aborted 结束，不留下没有结束的运行", async () => {
    const ac = new AbortController();
    const phone = new Phone();
    const client = new FakeClient(['{"action":"tap","element":0,"reason":"r"}', '{"action":"input","text":"露营","reason":"r"}']);
    const origComplete = client.complete.bind(client);
    client.complete = async (req, signal) => {
      const r = await origComplete(req, signal);
      ac.abort(); // 第一步规划时用户按了 Ctrl-C
      return r;
    };
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(client) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        signal: ac.signal,
      },
      searchTask("x1"),
    );
    assert.equal(r.outcome, "aborted");
    assert.deepEqual(phone.executed, ["act.tap"], "已经规划好的那一步照常执行，之后不再继续");
    assert.equal(readRun(root, ACC, "x1").events.at(-1)!.type, "RunFinished");
  });
});

describe("示范学习", () => {
  test("请人示范期间录下人的动作写成 HumanActionObserved；等待期间不观察屏幕", async () => {
    const { TerminalHumanChannel } = await import("../execution/terminal-human.ts");
    const { PassThrough } = await import("node:stream");
    const phone = new Phone();
    let observing = 0;
    let recording = false;
    const origObserve = phone.observe.bind(phone);
    phone.observe = async () => {
      if (recording) observing++;
      return origObserve();
    };
    const input = new PassThrough();
    const human = new TerminalHumanChannel({ input, output: new PassThrough(), pollMs: 5 });
    const origNotify = human.notify.bind(human);
    human.notify = async (r) => {
      const t = await origNotify(r);
      setTimeout(() => {
        phone.page = "search";
        phone.composer = "露营";
        input.write("\n");
      }, 40);
      return t;
    };
    const demoRecorder = {
      start: () => void (recording = true),
      stop: async () => {
        recording = false;
        return [
          { kind: "tap" as const, text: "搜索", desc: "", className: "android.widget.TextView", activity: "home", at: "t1" },
          { kind: "input" as const, text: "露营", desc: "", className: "android.widget.EditText", activity: "search", at: "t2" },
        ];
      },
    };
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: new ModelPlanner({ router: router(new FakeClient([])) }),
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
        human,
        demoRecorder,
        maxAttempts: 0,
      },
      searchTask("demo1"),
    );
    assert.equal(r.outcome, "success");
    assert.equal(observing, 0, "录制期间没有观察屏幕（与事件流冲突）");
    const seen = readRun(root, ACC, "demo1").events.filter((e) => e.type === "HumanActionObserved");
    assert.deepEqual(seen.map((e) => (e.type === "HumanActionObserved" ? `${e.payload.kind}:${e.payload.text}` : "")), ["tap:搜索", "input:露营"]);
  });

  test("示范复跑：按示范步骤执行，标明来自哪次示范；某步失败交给模型", async () => {
    const { DemoReplayPlanner } = await import("../execution/demo-replay-planner.ts");
    const steps = [
      { kind: "tap" as const, text: "搜索", desc: "", className: "c", activity: null, at: "t1" },
      { kind: "input" as const, text: "露营", desc: "", className: "c", activity: null, at: "t2" },
    ];
    const phone = new Phone();
    const client = new FakeClient([]);
    const replayer = new DemoReplayPlanner({ steps, inner: new ModelPlanner({ router: router(client) }) });
    const writer = new TrajectoryWriter({ root, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner: replayer,
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
      },
      { ...searchTask("rp1"), demonstrationRunId: "demo1" },
    );
    assert.equal(r.outcome, "success");
    assert.equal(replayer.replayed, 2);
    assert.equal(client.requests.length, 0, "照示范做完即通过规则验收，没调用模型");
    const st = readRun(root, ACC, "rp1").events[0]!;
    assert.ok(st.type === "RunStarted" && st.payload.demonstration_run_id === "demo1");

    // 示范里的控件找不到：交给模型接手
    const phone2 = new Phone();
    const client2 = new FakeClient(['{"action":"tap","element":0,"reason":"r"}', '{"action":"input","text":"露营","reason":"r"}']);
    const bad = new DemoReplayPlanner({ steps: [{ ...steps[0]!, text: "旧入口" }, steps[1]!], inner: new ModelPlanner({ router: router(client2) }) });
    const writer2 = new TrajectoryWriter({ root, fsync: false });
    await runTask(
      {
        writer: writer2,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone2),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(root, writer2),
        observer: phone2,
        planner: bad,
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => "pa-1",
        autonomy: null,
        socialQuotaRemaining: 0,
      },
      searchTask("rp2"),
    );
    assert.deepEqual(bad.deviation?.step, 1);
    assert.match((client2.requests[0]!.parts[0] as { text: string }).text, /做到第 1 步时走偏/);
  });
});

describe("失败归因的模型复核", () => {
  test("时间线带序号；输出不合法的标签时重问；调用失败记为没做成", async () => {
    const { ModelFailureReviewer, timeline } = await import("./failure-reviewer.ts");
    const events = await (async () => {
      const r = await run(new Phone(), new FakeClient(['{"action":"fail","reason":"不会"}', '{"action":"fail","reason":"还是不会"}']), searchTask("fr1"));
      assert.equal(r.outcome, "fail");
      return readRun(root, ACC, "fr1").events;
    })();
    assert.match(timeline(events), /\[\d+\] 模型决策：/);
    // 真机：滑动起点落在屏幕外，复核看不到坐标和屏幕尺寸，就把它归成了 app 层缺口
    const swipe = [
      { ...events[0]!, seq: 1, type: "ObservationTaken", payload: { ...(events.find((e) => e.type === "ObservationTaken")!.payload as object), screen: { width: 720, height: 1612 } } },
      { ...events[0]!, seq: 2, type: "ModelCalled", payload: { role: "execution_decision", model: "m", input_refs: [], input_summary: "子目标 task#1；截图：有；元素 0 个", output: '{"action":"swipe"}', tokens: { input: 0, output: 0 }, cost: 0, latency_ms: 1, timed_out: false } },
      { ...events[0]!, seq: 3, type: "ActionRequested", payload: { primitive: "act.swipe", channel: "L0", args: { x1: 540, y1: 1800, x2: 540, y2: 600 }, target: null, via_skill: null, inverse: null } },
    ] as unknown as typeof events;
    const t = timeline(swipe);
    assert.match(t, /\[1\] 屏幕尺寸：720x1612 像素/);
    assert.match(t, /\[2\] 模型决策（这一屏没有拿到元素列表，只有截图）/);
    assert.match(t, /\[3\] 动作：act\.swipe 从\(540,1800\)到\(540,600\)/);
    const client = new FakeClient(['{"primary":"bogus"}', '{"primary":"app_gap","secondary":null,"root_seq":5,"reason":"不知道入口"}']);
    const reviewer = new ModelFailureReviewer(router(client), () => () => null);
    assert.deepEqual(await reviewer.review("fr1", events), { primary: "app_gap", secondary: null, rootSeq: 5, reason: "不知道入口" });
    const down = new ModelFailureReviewer(router(new FakeClient([{ text: "", error: "503", tokens: { input: 0, output: 0 }, cost: 0 }])), () => () => null);
    assert.ok("unavailable" in (await down.review("fr1", events)));
  });
});

describe("数列表：把代码整理的条目和画面变化交给模型（小红书验证发现）", () => {
  const view = (extra: Partial<PlannerView>): PlannerView =>
    ({
      task: { runId: "r", taskText: "一共有几项" },
      subgoal: { id: "task", description: "一共有几项", acceptanceRules: [], accept: () => false },
      attempt: 1,
      mode: "learning",
      observation: { package: "p", activity: null, fingerprint: "f", texts: [], inputFocused: false, composerText: null, pageKind: null, elements: [] },
      lastDecision: null,
      pendingAction: null,
      feedback: null,
      lastExecution: null,
      recordModelCall: () => {},
      ...extra,
    }) as unknown as PlannerView;
  const prompt = async (v: PlannerView) => {
    const client = new FakeClient(['{"action":"wait","reason":"r"}']);
    await new ModelPlanner({ router: router(client) }).next(v);
    return (client.requests[0]!.parts[0] as { text: string }).text;
  };

  test("仅授权截图时不得通过输入框、失败原因或纠偏反馈外发控件文字", async () => {
    const cfg = parseModelsConfig(rawConfig({consent:{screenshots:true,uiTree:false,acknowledgedAt:"today"}}));
    const client = new FakeClient(['{"action":"wait","reason":"r"}']);
    const model = new ModelPlanner({router:new ModelRouter(cfg,()=>client)});
    const state = view({recovery:"cycle",feedback:"同一路线：控件文字",lastExecution:{primitive:"act.tap",ok:false,error:"控件文字"}});
    state.observation.inputFocused = true;
    state.observation.composerText = "控件文字";
    state.observation.raw = {treeXml:null,png:new Uint8Array([1])};
    await model.next(state);
    const request = JSON.stringify(client.requests[0]!.parts);
    assert.doesNotMatch(request,/控件文字/);
    assert.match(request,/换一条路径/);
  });

  test("卡住用显式顾问，主路由过载后用后备模型，鉴权失败不切换", async () => {
    const cfg = parseModelsConfig(rawConfig({roles:{
      execution_decision:{endpoint:"main",model:"first",vision:true},
      advisor:{endpoint:"main",model:"advisor"},
      fallback:{endpoint:"main",model:"second"},
    }}));
    const error = (error:string) => ({text:"",error,cost:0.01,tokens:{input:10,output:0}});
    const client = new FakeClient(['{"action":"back"}',error("503 overloaded"),error("503 overloaded"),error("503 overloaded"),'{"action":"done","reason":"核对完成"}',error("401 unauthorized")]);
    const model = new ModelPlanner({router:new ModelRouter(cfg,()=>client,Date.now,{sleep:async()=>{}})});
    const calls: string[] = [];
    const recordModelCall: PlannerView["recordModelCall"] = r => { calls.push(r.model); };
    const first = view({recovery:"cycle",recordModelCall});
    first.observation.raw = {treeXml:null,png:new Uint8Array([1,2])};
    await model.next(first);
    assert.equal(client.requests[0]!.role,"advisor");
    assert.ok(client.requests[0]!.parts.every(x=>x.type === "text"));
    const result = await model.next(view({recordModelCall}));
    assert.equal(result.kind,"claim_done");
    await model.next(view({recordModelCall}));
    assert.deepEqual(calls,["advisor","first","second","first"]);
  });

  test("可靠的条目清单按编号列出，并要求以它为准；不可靠时退回各屏文字", async () => {
    const ok = await prompt(view({ mergedList: { items: [{ title: "账号与安全", texts: ["账号与安全"] }, { title: "自动刷新", texts: ["自动刷新", "开启后自动刷新"] }], headers: ["功能"], reliable: true, screens: 2 }, seenTexts: ["账号与安全"] }));
    assert.match(ok, /跨 2 屏合并去重的列表条目（共 2 条；分组标题不算条目：功能）/);
    assert.match(ok, /2\. 自动刷新 \/ 开启后自动刷新/);
    assert.doesNotMatch(ok, /各屏看到过的文字/);
    const flat = await prompt(view({ mergedList: { items: [{ title: "a", texts: ["a"] }], headers: [], reliable: false, screens: 1 }, seenTexts: ["a", "b"] }));
    assert.doesNotMatch(flat, /列表条目/);
    assert.match(flat, /各屏看到过的文字/);
  });

  test("上一步执行后画面没变，告诉模型（上滑没变化通常说明到底）", async () => {
    const p = await prompt(view({ lastExecution: { primitive: "act.swipe", ok: true, error: null, screenChanged: false } }));
    assert.match(p, /执行后画面没有变化：上滑没变化通常说明已经到底/);
  });
});

describe("裁判看过程画面（P1-1）", () => {
  const obs = (seq: number, activity: string, fp: string, frame: string | null, tree: string | null) =>
    ({ event_id: `e${seq}`, schema_version: 1, type: "ObservationTaken", run_id: "r", seq, ts: "2026-12-10T10:00:00.000Z", scope: { kind: "account", account_id: "a" }, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload: { frame: frame ? { sha256: frame, kind: "png", bytes: 3 } : null, frame_source: "adb", frame_age_ms: 0, tree: tree ? { sha256: tree, kind: "xml", bytes: 3 } : null, tree_frame_skew_ms: null, package: "com.demo", activity, fingerprint: fp, node_id: null, temp_page_id: null, screen_visible: true } }) as never;
  const started = { event_id: "e0", schema_version: 1, type: "RunStarted", run_id: "r", seq: 0, ts: "2026-12-10T10:00:00.000Z", scope: { kind: "account", account_id: "a" }, device_id: null, source: "execution", causation_id: null, subgoal_id: null, payload: { trigger: "user", task_template: null, task_text: "看深色模式当前档位", mode: "execution", playbook_id: null, pending_action_id: null } } as never;

  const cfgWith = (uiTree: boolean) =>
    parseModelsConfig(rawConfig({ consent: { screenshots: true, uiTree, acknowledgedAt: "2026-12-07" }, roles: { default: { endpoint: "main", model: "cheap" }, judging: { endpoint: "main", model: "vl", vision: true } } }));
  const blobs = (ref: { kind: string }) => (ref.kind === "png" ? new Uint8Array([1, 2, 3]) : new TextEncoder().encode('<hierarchy><node text="深色模式" bounds="[0,0][10,10]" /><node text="跟随系统" bounds="[0,10][10,20]" /></hierarchy>'));

  test("历史轨迹中间曾出现扫码页：裁判和失败归因均不读图、不外发", async () => {
    const client = new FakeClient(['{"verdict":"pass","reason":"不应调用"}']);
    const modelRouter = new ModelRouter(cfgWith(true), () => client);
    const events = [started, obs(1, ".scan.ScanNewActivity", "fp", "png", "tree"), obs(2, "A", "end", "last", "lastXml")];
    let reads = 0;
    const read = () => { reads++; return null; };
    const result = await new ModelJudge(modelRouter).review("r", events, read);
    const { ModelFailureReviewer } = await import("./failure-reviewer.ts");
    const review = await new ModelFailureReviewer(modelRouter, () => read).review("r", events);
    assert.equal(client.requests.length, 0);
    assert.equal(reads, 0);
    assert.ok(result.unavailable && "unavailable" in review);
  });

  test("仅授权截图时，裁判摘要不能把控件树整理的跨屏清单作为文字外发", async () => {
    const client = new FakeClient(['{"verdict":"uncertain","reason":"证据不足"}']);
    const judge = new ModelJudge(new ModelRouter(cfgWith(false), () => client));
    const sub = { type: "SubgoalStarted", payload: { subgoal_id: "task", description: "整理视频", acceptance_rules: [] } } as never;
    const claim = { type: "SubgoalAccepted", payload: { subgoal_id: "task", rule_results: { planner_claimed: true, ranked_tree: true }, claim: "仅控件树可见的标题" } } as never;
    const action = {type:"ActionRequested",payload:{primitive:"act.tap",args:{},target:{text:"仅控件树可见的按钮"}}} as never;
    await judge.review("r", [started, sub, obs(1, "A", "fp", "png", "xml"), action, claim], blobs as never);
    assert.doesNotMatch(JSON.stringify(client.requests[0]!.parts), /仅控件树可见/);
  });

  test("补查按行号和缺失字段找早期来源帧", async () => {
    const client = new FakeClient(['{"verdict":"pass","reason":"可见"}']);
    const judge = new ModelJudge(new ModelRouter(cfgWith(true), () => client));
    const claim = {type:"SubgoalAccepted",payload:{subgoal_id:"task",rule_results:{ranked_tree:true},
      claim:"1. 山谷 · 甲 · 5", sources:[{title:1,author:1,likes:2}]}} as never;
    const observations = Array.from({length:12},(_,i)=>obs(i+1,"A.main","fp","p"+i,"x"+i));
    await judge.review("r",[started,...observations,claim],blobs as never,{stopped:()=>false,record:()=>{},missing:"第 1 条点赞数不明确"});
    assert.match(JSON.stringify(client.requests[0]!.parts),/过程中第 2 步/);
  });

  test("同一页面只留最后一张；过程画面单独标注，最后一幅另起", async () => {
    const client = new FakeClient(['{"verdict":"pass","reason":"对上了"}']);
    const judge = new ModelJudge(new ModelRouter(cfgWith(true), () => client));
    const events = [started, obs(1, "A.main", "fp1", "p1", null), obs(2, "A.general", "fp2", "p2", "x2"), obs(3, "A.general", "fp2", "p3", "x3"), obs(4, "A.dark", "fp3", "p4", "x4")];
    const r = await judge.review("r", events, blobs as never);
    assert.equal(r.pass, true);
    const parts = client.requests[0]!.parts;
    const imgs = parts.filter((p) => p.type === "image");
    assert.equal(imgs.length, 3, "两幅过程画面（同页面去重后）+ 最后一幅");
    assert.ok(parts.some((p) => p.type === "text" && p.text.includes("过程中第 3 步")), "过程画面有标注（同页面去重后留最后一次）");
    assert.ok(parts.some((p) => p.type === "text" && p.text.includes("结束时的画面")));
    assert.ok(parts.some((p) => p.type === "text" && p.text.includes("深色模式")), "带上了控件树文字");
  });

  test("用户没同意发控件树：只发画面，不带文字", async () => {
    const client = new FakeClient(['{"verdict":"pass","reason":"ok"}']);
    const judge = new ModelJudge(new ModelRouter(cfgWith(false), () => client));
    const events = [started, obs(1, "A.main", "fp1", "p1", "x1"), obs(2, "A.dark", "fp3", "p4", "x4")];
    await judge.review("r", events, blobs as never);
    assert.ok(!client.requests[0]!.parts.some((p) => p.type === "text" && p.text.includes("跟随系统")), "控件树文字不发送");
  });
});

describe("模型路由来源：宿主注入优先（P1-15）", () => {
  test("有注入就用注入的，不去读文件（文件根本不存在也不报错）", async () => {
    const { resolveModelsConfig } = await import("./config.ts");
    const c = resolveModelsConfig({ injected: rawConfig(), fallbackFile: "/definitely/not/here/models.json" });
    assert.equal(c.endpoints["main"]!.baseUrl, "https://example.com/v1");
  });

  test("没有注入时读本地文件：开发与评测走这条", async () => {
    const { resolveModelsConfig } = await import("./config.ts");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "models-")), "m.json");
    writeFileSync(file, JSON.stringify(rawConfig()));
    assert.equal(resolveModelsConfig({ fallbackFile: file }).roles["default"]!.model, "cheap");
  });

  test("两条路都没有：明确报错，指出该由宿主下发", async () => {
    const { resolveModelsConfig, ModelConfigError } = await import("./config.ts");
    assert.throws(() => resolveModelsConfig(), (e: unknown) => e instanceof ModelConfigError && /宿主/.test((e as Error).message));
  });

  test("注入的内容不合法：直接报错，不回落本地文件", async () => {
    const { resolveModelsConfig, ModelConfigError } = await import("./config.ts");
    assert.throws(() => resolveModelsConfig({ injected: { consent: {} }, fallbackFile: "/definitely/not/here.json" }), (e: unknown) => e instanceof ModelConfigError);
  });
});

describe("滑动端点留在安全区", () => {
  test("真机 1440x2560：up 的起点不能落到物理屏底边（1920），否则上滑被系统当成回桌面", async () => {
    const phone = new Phone();
    phone.screen = { width: 1440, height: 2560 };
    const client = new FakeClient(['{"action":"swipe","direction":"up","reason":"看更多"}', '{"action":"done","reason":"ok"}']);
    await run(phone, client, searchTask("sw1"));
    const s = phone.swipes[0]!;
    assert.equal(s["x1"], s["x2"], "上滑是竖直的");
    assert.ok(Number(s["y1"]) < 1920, `y1=${String(s["y1"])} 落在了物理屏底边`);
    assert.ok(Number(s["y2"]) >= 2560 * 0.15 - 1, "终点不碰顶部状态栏");
  });

  test("四个方向都在屏内、且不贴边", async () => {
    const phone = new Phone();
    phone.screen = { width: 1440, height: 2560 };
    for (const dir of ["up", "down", "left", "right"]) {
      const client = new FakeClient([`{"action":"swipe","direction":"${dir}","reason":"看更多"}`, '{"action":"done","reason":"ok"}']);
      await run(phone, client, searchTask(`sw-${dir}`));
      const s = phone.swipes.at(-1)!;
      for (const k of ["x1", "y1", "x2", "y2"]) {
        const v = Number(s[k]);
        assert.ok(v >= 0 && v <= (k.startsWith("x") ? 1440 : 2560), `${dir} ${k}=${v} 超出屏幕`);
      }
    }
  });
});

describe("每角色思考预算", () => {
  const withBudget = (thinkingBudget?: number) =>
    parseModelsConfig({ ...rawConfig(), roles: { default: { endpoint: "main", model: "m", maxTokens: 1024, ...(thinkingBudget === undefined ? {} : { thinkingBudget }) } } });

  test("默认不加思考额度：请求上限就是 maxTokens", async () => {
    const client = new FakeClient(["好的"]);
    await router(client, withBudget()).call("execution_decision", { system: "", parts: [] });
    assert.equal(client.requests[0]!.maxTokens, 1024);
  });

  test("配了思考预算：请求上限 = 正文额度 + 思考额度", async () => {
    const client = new FakeClient(["好的"]);
    await router(client, withBudget(3000)).call("execution_decision", { system: "", parts: [] });
    assert.equal(client.requests[0]!.maxTokens, 4024);
  });

  test("截断重试在总额上翻倍，且仍受上限约束", async () => {
    const truncated = { text: "", error: "输出被截断（maxTokens=1024 不够，可能被思考过程用完），请调大该角色的 maxTokens", tokens: { input: 1, output: 1 }, cost: 0 };
    const client = new FakeClient([truncated, "好的"]);
    await router(client, withBudget(3000)).call("execution_decision", { system: "", parts: [] });
    assert.deepEqual(client.requests.map((r) => r.maxTokens), [4024, 8048]);
    const huge = new FakeClient([truncated, "好的"]);
    await router(huge, withBudget(15000)).call("execution_decision", { system: "", parts: [] });
    assert.equal(huge.requests[1]!.maxTokens, 16384, "翻倍后封顶");
  });

  test("调用方显式给的 maxTokens 也加上思考额度", async () => {
    const client = new FakeClient(["好的"]);
    await router(client, withBudget(500)).call("execution_decision", { system: "", parts: [], maxTokens: 200 });
    assert.equal(client.requests[0]!.maxTokens, 700);
  });

  test("思考预算必须是非负整数", () => {
    assert.throws(() => withBudget(-1), /thinkingBudget/);
    assert.throws(() => withBudget(1.5), /thinkingBudget/);
  });
});

describe("模型额度耗尽单独归因", () => {
  const poolEmpty = (error: string) => ({ text: "", error, tokens: { input: 0, output: 0 }, cost: 0 });

  test("额度类报错标记 quotaExhausted，且不重试", async () => {
    for (const msg of ["400 租户积分池余额不足，调用已暂停（pool_empty）", "insufficient_quota: You exceeded your current quota", "402 Payment Required", "账户欠费，请充值", "422 Budget has been exceeded! Key=leiqiang Current cost: 473.5, Max budget: 472.6"]) {
      const client = new FakeClient([poolEmpty(msg), "不该被用到"]);
      const r = await router(client).call("execution_decision", { system: "", parts: [] });
      assert.equal(r.ok, false, msg);
      assert.equal(r.quotaExhausted, true, msg);
      assert.equal(client.requests.length, 1, "额度没了，重试只是空耗");
    }
  });

  test("普通失败与限流不算额度耗尽", async () => {
    for (const msg of ["500 Internal Server Error", "429 Too Many Requests", "连接被重置"]) {
      const client = new FakeClient([poolEmpty(msg)]);
      const r = await router(client).call("execution_decision", { system: "", parts: [] });
      assert.notEqual(r.quotaExhausted, true, msg);
    }
  });
});

describe("输出截断重试（P1-8）", () => {
  const truncated = { text: "", error: "输出被截断（maxTokens=1024 不够，可能被思考过程用完），请调大该角色的 maxTokens", tokens: { input: 10, output: 5 }, cost: 0 };

  test("截断一次后成功：上限翻倍重试，响应标记 retried", async () => {
    const client = new FakeClient([truncated, "好的"]);
    const r = await router(client).call("execution_decision", { system: "", parts: [{ type: "text", text: "t" }] });
    assert.equal(client.requests.length, 2);
    assert.equal(client.requests[0]!.maxTokens, 4096);
    assert.equal(client.requests[1]!.maxTokens, 8192, "重试时把上限翻倍");
    assert.match(client.requests[1]!.system, /只返回一个最短且完整的动作 JSON/);
    assert.deepEqual([r.ok, r.retried], [true, true]);
  });

  test("连续三次截断：按有界预算扩展，不会无限重试", async () => {
    const client = new FakeClient([truncated, truncated, truncated, truncated]);
    const r = await router(client).call("execution_decision", { system: "", parts: [] });
    assert.equal(client.requests.length, 3, "不会无限重试");
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /截断/);
  });

  test("裁判连续截断时逐步扩大上限", async () => {
    const client = new FakeClient([truncated, truncated, truncated, "通过"]);
    const cfg = parseModelsConfig(rawConfig({
      roles: { default: { endpoint: "main", model: "cheap" }, judging: { endpoint: "main", model: "judge", maxTokens: 1024 } },
    }));
    const r = await router(client, cfg).call("judging", { system: "", parts: [] });
    assert.equal(r.ok, true);
    assert.deepEqual(client.requests.map((x) => x.maxTokens), [1024, 2048, 4096, 8192]);
    assert.ok(client.requests.every(request => request.system === ""), "裁判重试保持原裁判协议");
    assert.equal(r.retried, true);
  });

  test("超时不重试（那是另一类故障，重试只会更慢）", async () => {
    const client = new FakeClient(["hang"]);
    const r = await router(client).call("execution_decision", { system: "", parts: [] });
    assert.equal(client.requests.length, 1);
    assert.equal(r.timedOut, true);
  });
});

describe("重试继承时间预算（真机 dy.browse_nolike 第二轮刷了约两倍时长）", () => {
  const view = (extra: Partial<PlannerView>): PlannerView =>
    ({
      task: { runId: "r", taskText: "在抖音刷两分钟推荐视频，最后总结类别" },
      subgoal: { id: "task", description: "刷两分钟推荐视频", acceptanceRules: [], accept: () => false },
      attempt: 1,
      mode: "learning",
      observation: { package: "com.ss.android.ugc.aweme", activity: null, fingerprint: "f", texts: [], inputFocused: false, composerText: null, pageKind: null, elements: [] },
      lastDecision: null,
      pendingAction: null,
      feedback: null,
      lastExecution: null,
      elapsedMs: 0,
      recordModelCall: () => {},
      ...extra,
    }) as unknown as PlannerView;
  const prompt = async (v: PlannerView) => {
    const client = new FakeClient(['{"action":"wait","reason":"r"}']);
    await new ModelPlanner({ router: router(client) }).next(v);
    return (client.requests[0]!.parts[0] as { text: string }).text;
  };

  test("把本次运行已用时告诉模型，重试时提醒限时任务达到时长就收尾", async () => {
    const p = await prompt(view({ attempt: 2, elapsedMs: 124000 }));
    assert.match(p, /124 秒/);
    assert.match(p, /第 2 次尝试/);
    assert.match(p, /限时|时长|收尾/);
  });

  test("重试带着上一次尝试的动作记忆，不是从零开始", async () => {
    const client = new FakeClient(['{"action":"swipe","direction":"up","reason":"刷推荐"}', '{"action":"wait","reason":"r"}']);
    const planner = new ModelPlanner({ router: router(client) });
    await planner.next(view({ attempt: 1, elapsedMs: 60000 }));
    await planner.next(view({ attempt: 2, elapsedMs: 124000 }));
    const second = (client.requests[1]!.parts[0] as { text: string }).text;
    assert.match(second, /swipe/);
    assert.match(second, /刷推荐/);
  });
});

describe("输出截断：半截 JSON 也要判为截断并翻倍重试（真机 xhs.list_notes 31 次调用空耗）", () => {
  const sse = (content: string, finish: string, out: number) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }], usage: { prompt_tokens: 1000, completion_tokens: out, total_tokens: 1000 + out } })}\n\ndata: [DONE]\n\n`;
  test("stopReason=length 但已有半截 JSON：判为截断、翻倍 maxTokens 重试，不当成正常输出", async (t) => {
    const bodies: string[] = [];
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      // 第一次：长 observe 把额度用完，JSON 被截断在半路；第二次（翻倍额度）：完整 JSON
      return new Response(bodies.length === 1 ? sse('{"observe":"x","action":"swipe","directio', "length", 4096) : sse('{"action":"wait","reason":"r"}', "stop", 50), { headers: { "Content-Type": "text/event-stream" } });
    });
    const cfg = parseModelsConfig(rawConfig({
      endpoints: { main: { baseUrl: "http://127.0.0.1:9/v1/", apiKey: "k" } },
      roles: { default: { endpoint: "main", model: "m", maxTokens: 1024 } },
      consent: { screenshots: false, uiTree: false, acknowledgedAt: "2026-12-14" },
    }));
    const r = await new ModelRouter(cfg, piClient).call("execution_decision", { system: "s", parts: [{ type: "text", text: "hi" }] });
    assert.equal(bodies.length, 2, "应翻倍重试一次");
    assert.equal(r.retried, true);
    assert.deepEqual(r.tokens, { input: 2000, output: 4146 });
    assert.equal(r.ok, true);
    assert.equal(r.text, '{"action":"wait","reason":"r"}');
    const cap = (b: string) => JSON.parse(b).max_completion_tokens ?? JSON.parse(b).max_tokens;
    assert.ok(cap(bodies[1]!) > cap(bodies[0]!), "重试额度应翻倍");
  });
});
