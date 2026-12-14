import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PageCandidates } from "../knowledge/page-candidates.ts";
import { guessUnknownPage, type UnknownPageDeps } from "./unknown-page.ts";

/**
 * 页面识别只在匹配不上时调用（P1-10）。这里用计数替身验证「正常路径不增加调用」。
 */

function setup(opts: { known?: boolean; guess?: { name: string; kind: null; confident: boolean } | null } = {}) {
  const calls: string[] = [];
  const deps: UnknownPageDeps = {
    lookup: () => (opts.known ? { nodeId: "n-1" } : null),
    recognizer: {
      async recognize(i) {
        calls.push(i.activity);
        return opts.guess === undefined ? { name: "设置页", kind: null, confident: true } : opts.guess;
      },
    },
    candidates: new PageCandidates(),
  };
  const obs = { app: "com.demo", fingerprint: "fp-new", activity: "A.New", texts: ["设置", "通用"], now: 1_000 };
  return { deps, obs, calls };
}

describe("页面识别：只在匹配不上时调用", () => {
  test("页面图认识：一次模型调用都不加", async () => {
    const { deps, obs, calls } = setup({ known: true });
    assert.equal(await guessUnknownPage(deps, obs), null);
    assert.deepEqual(calls, []);
    assert.deepEqual(deps.candidates.list(), []);
  });

  test("匹配不上：调用一次，结果作为候选记下", async () => {
    const { deps, obs, calls } = setup();
    const guess = await guessUnknownPage(deps, obs);
    assert.deepEqual(guess, { name: "设置页", kind: null, confident: true });
    assert.equal(calls.length, 1);
    assert.deepEqual(deps.candidates.list().map((c) => [c.fingerprint, c.name]), [["fp-new", "设置页"]]);
  });

  test("同一个页面第二次：不再问模型", async () => {
    const { deps, obs, calls } = setup();
    await guessUnknownPage(deps, obs);
    await guessUnknownPage(deps, obs);
    assert.equal(calls.length, 1, "认过就不再调用");
    assert.equal(deps.candidates.list().length, 1);
  });

  test("没有指纹：不调用，也不记候选（记不住）", async () => {
    const { deps, obs, calls } = setup();
    assert.equal(await guessUnknownPage(deps, { ...obs, fingerprint: null }), null);
    assert.deepEqual(calls, []);
  });

  test("模型没认出来：不写候选，不抛", async () => {
    const { deps, obs, calls } = setup({ guess: null });
    assert.equal(await guessUnknownPage(deps, obs), null);
    assert.equal(calls.length, 1);
    assert.deepEqual(deps.candidates.list(), []);
  });
});
