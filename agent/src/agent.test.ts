import { describe, expect, test } from "bun:test";
import { buildPrompt, sanitize, stubLocate, treeIndices, type LocateRequest } from "./locate";
import { handleLine, handlers } from "./main";
import { Router, cost } from "./router";

const req: LocateRequest = {
  intent: "底部导航「我」",
  tree: '[3] TextView "首页" (100,1850) click\n[7] TextView "我的" (980,1850) click\n',
  screenW: 1080,
  screenH: 1920,
  runId: "r1",
};

describe("router", () => {
  test("defaults and env overrides", () => {
    const r = new Router({ LOOP_MODEL_LOCATE: "ark:doubao-vision", LOOP_PRICE_DOUBAO_VISION: "1,0.2,3" });
    expect(r.route("locate")).toEqual({ provider: "ark", model: "doubao-vision", price: { input: 1, cachedInput: 0.2, output: 3 } });
    expect(r.route("caption").provider).toBe("anthropic");
    expect(r.configured("locate")).toBe(false);
    expect(new Router({ LOOP_KEY_QWEN: "k" }).configured("locate")).toBe(true);
    expect(() => new Router({ LOOP_MODEL_REPLY: "nocolon" }).route("reply")).toThrow();
  });

  test("cost counts cached tokens at the cached price", () => {
    const p = { input: 2, cachedInput: 0.5, output: 8 };
    expect(cost(p, { inputTokens: 1_000_000, cachedTokens: 600_000, outputTokens: 100_000 })).toBeCloseTo(0.8 + 0.3 + 0.8);
  });
});

describe("locate helpers", () => {
  test("prompt carries intent and tree", () => {
    const p = buildPrompt(req);
    expect(p).toContain("底部导航「我」");
    expect(p).toContain('[7] TextView "我的"');
  });

  test("sanitize drops unknown nodes and off-screen points", () => {
    const idx = treeIndices(req.tree);
    expect([...idx]).toEqual([3, 7]);
    const base = { found: true, confidence: 0.9, reason: "r", x: null, y: null };
    expect(sanitize({ ...base, node: 7 }, req, idx)).toMatchObject({ node: 7, found: true });
    expect(sanitize({ ...base, node: 99 }, req, idx)).toMatchObject({ node: null, found: false, confidence: 0 });
    expect(sanitize({ ...base, node: null, x: 5000, y: 10 }, req, idx)).toMatchObject({ found: false });
    expect(sanitize({ ...base, node: null, x: 500, y: 10 }, req, idx)).toMatchObject({ found: true, x: 500, y: 10 });
  });
});

describe("rpc", () => {
  const h = handlers(new Router({}));
  test("ping, unknown method, bad json, notification", async () => {
    expect(JSON.parse((await handleLine('{"jsonrpc":"2.0","id":1,"method":"ping"}', h))!)).toMatchObject({ id: 1, result: { ok: true } });
    expect(JSON.parse((await handleLine('{"jsonrpc":"2.0","id":2,"method":"nope"}', h))!).error.code).toBe(-32601);
    expect(JSON.parse((await handleLine("{oops", h))!).error.code).toBe(-32700);
    expect(await handleLine('{"jsonrpc":"2.0","method":"ping"}', h)).toBeNull();
  });

  test("locate without a key answers not-found instead of failing", async () => {
    const out = JSON.parse((await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "locate", params: req }), h))!);
    expect(out.result).toMatchObject({ found: false, costCny: 0 });
  });
});

test("stub locate matches quoted words against clickable lines", () => {
  const tree = '[52] ViewGroup desc="首页" (144,2492) click selected\n[60] ViewGroup desc="我" (1296,2492) click\n[61] TextView "我" (1296,2494)\n';
  expect(stubLocate({ ...req, intent: "底部导航最右边的「我」", tree })).toMatchObject({ node: 60, found: true });
  expect(stubLocate({ ...req, intent: "「设置」", tree }).found).toBe(false);
});
