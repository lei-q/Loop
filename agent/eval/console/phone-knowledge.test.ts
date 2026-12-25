import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { phoneKnowledge, knowledgeRef } from "./phone-knowledge";
import { appHashOf } from "../../../cloud/src/protocol.ts";

test("本机按应用分区关联失败步骤、包版本与流程证据，只输出结构和匿名引用", () => {
  const home = mkdtempSync(join(tmpdir(), "loop-atlas-test-"));
  try {
    const settings = join(home, "settings.json");
    const now = Date.now();
    const app = "com.xingin.xhs";
    const root = join(home, "phone-engine", "a".repeat(64));
    const save = (path: string, value: unknown) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), JSON.stringify(value));
    };
    const id = "cloud.flow.123456789abc",
      bundleId = "bnd-123456789abcdef0";
    const secret = "PRIVATE_DATA";
    save("scope.json", { app, accounts: [secret], phoneId: secret });
    const actions = [
      { primitive: "act.tap", args: { text: secret }, target: { text: secret } },
      { primitive: "act.back" },
    ];
    const evidence = [1, 2, 3].map((i) => ({ runId: secret + i, success: true, at: now, appVersion: "9.49.0" }));
    const nodes = ["a", "b"].map((n) => ({
      id: n,
      name: secret,
      fingerprints: [n.repeat(16)],
      annotations: [secret],
      invalid: false,
      profiles: [
        {
          environment: { version: "9.49.0", locale: "zh-CN" },
          version: secret,
          features: { layout: "portrait", anchors: ["搜索", secret], containers: [] },
          evidence,
        },
      ],
    }));
    const step = { from: "a", to: "b", action: actions[0] };
    save("knowledge/" + app + ".graph.json", {
      app,
      nodes,
      edges: [{ ...step, id: secret, outcomes: evidence, negatives: [{ intent: secret }] }],
    });
    save("knowledge/playbooks.json", [
      { id: "pb-000000000001", app, template: secret, steps: [step], outcomes: evidence },
    ]);
    save("skills/skills/local.demo/skill.json", {
      id: "local.demo",
      version: "v-123456789abc",
      content: { app, name: secret, notes: "来源流程：pb-000000000001", steps: actions },
    });
    const signed = { kind: "skill", id, rollbackId: secret, payload: { steps: actions } };
    save("knowledge/builtin.json", {
      candidates: [{ ...signed, bundleId, state: "promoted" }],
      signed: {
        [bundleId]: {
          manifest: { appHash: appHashOf(app) },
          expiresAt: new Date(now - 1).toISOString(),
          candidates: [signed],
        },
      },
    });
    const replay = { id, bundleId, version: bundleId, deviationAt: 2, attempted: 2, completed: 1, expected: 2 };
    const run = {
      runId: secret,
      app,
      at: new Date(now).toISOString(),
      outcome: "success",
      usage: { verification: "passed", replays: [replay] },
    };
    save("evolution/analysis-ledger.json", {
      runs: { one: run, two: run, interrupted: { ...run, runId: "other", outcome: "aborted" } },
    });
    symlinkSync(root, join(home, "phone-engine", "b".repeat(64)));
    mkdirSync(join(home, "phone-engine", "c".repeat(64)));
    const result = phoneKnowledge(true, settings, now);
    expect(result.warnings.length).toBe(1);
    expect(result.apps).toHaveLength(1);
    const first = result.apps[0];
    expect(first.coverage).toEqual([{ version: "9.49.0", covered: 1 }]);
    expect(first.skills[0].book).toBe("pb-000000000001");
    expect(first.skills[1].state).toBe("expired");
    expect(first.failures).toHaveLength(1);
    expect(first.failures[0]).toMatchObject({
      id,
      rev: bundleId,
      bundle: bundleId,
      step: 2,
      action: "返回",
      recovered: true,
      run: knowledgeRef(secret),
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(home);
    expect(phoneKnowledge(false, settings).apps[0].scope).toBe("示例");
    expect(phoneKnowledge(false, settings).warnings).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
