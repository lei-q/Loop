import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { canonicalJson } from "./cloud-contract.ts";
import {
  checkBundleSafety,
  installBuiltinBundle,
  promoteBuiltinCandidate,
  rollbackBuiltinBundle,
  verifyBuiltinBundle,
  type BuiltinBundle,
  type BundleCandidate,
} from "./builtin-bundle.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";

const NOW = Date.parse("2026-12-16T01:00:00.000Z");
const ISSUED = "2026-12-16T00:00:00.000Z";
const EXPIRES = "2027-01-16T00:00:00.000Z";
const KEY_ID = "bundle-key";
const keyPair = generateKeyPairSync("ed25519");
const PRIVATE_PEM = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const PUBLIC_KEYS = { [KEY_ID]: PUBLIC_PEM };
const APP = "com.example.demo";
const ROLLBACK_ID = "rb-bundle-0001";

const store = () => KnowledgeStore.open(mkdtempSync(join(tmpdir(), "loop-bundle-")));
const baseCtx = (s: KnowledgeStore) => ({ store: s, now: NOW, clientVersion: "0.1.43", engineMajor: 0, publicKeys: PUBLIC_KEYS });

function knowledgeCandidate(over: Partial<BundleCandidate> = {}): BundleCandidate {
  return {
    kind: "knowledge",
    id: "cand-knowledge-1",
    provenance: "builtin",
    rollbackId: ROLLBACK_ID,
    payload: {
      app: APP,
      nodes: [
        { id: "n-home", name: "首页", kind: "home", fingerprints: ["fp-home"], deepLink: null, isHome: true, activity: "A", invalid: false, lastVerifiedVersion: null, annotations: [] },
        { id: "n-settings", name: "设置页", kind: "settings", fingerprints: ["fp-settings"], deepLink: null, isHome: false, activity: "B", invalid: false, lastVerifiedVersion: null, annotations: [] },
      ],
      edges: [
        { id: "e-open-settings", from: "n-home", to: "n-settings", action: { primitive: "act.tap", args: {}, target: { text: "设置" } }, outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] },
      ],
      playbooks: [
        {
          id: "pb-bundle-open-settings",
          app: APP,
          template: "打开设置",
          steps: [{ from: "n-home", action: { primitive: "act.tap", args: {}, target: { text: "设置" } }, to: "n-settings" }],
          outcomes: [],
          invalid: false,
        },
      ],
      annotations: [{ nodeId: "n-settings", text: "内置提示：设置入口在首页右上" }],
      negatives: [{ edgeId: "e-open-settings", intent: "打开设置" }],
    },
    ...over,
  };
}

function skillCandidate(over: Partial<BundleCandidate> = {}): BundleCandidate {
  return {
    kind: "skill",
    id: "cand-skill-1",
    provenance: "builtin",
    rollbackId: "rb-bundle-0002",
    payload: {
      name: "打开设置",
      description: "从首页进入设置页",
      app: APP,
      notes: "只读导航",
      steps: [{ primitive: "act.tap", target: { text: "设置" } }],
    },
    ...over,
  };
}

function fixtureEvents(outcome: "success" | "fail"): AnyTrajectoryEvent[] {
  return [
    {
      event_id: "ev-1",
      schema_version: 1,
      type: "RunFinished",
      run_id: "run-fixture",
      seq: 1,
      ts: ISSUED,
      scope: { kind: "user" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { outcome, self_reported: outcome, steps: 1, cost: 0, prelim_failure_tag: null },
    } as unknown as AnyTrajectoryEvent,
  ];
}

const judge = (events: readonly AnyTrajectoryEvent[]) => {
  const fin = [...events].reverse().find((e) => e.type === "RunFinished");
  return { pass: fin?.type === "RunFinished" && fin.payload.outcome === "success" };
};

function unsigned(over: Partial<Omit<BuiltinBundle, "signature">> = {}): Omit<BuiltinBundle, "signature"> {
  return {
    schemaVersion: 1,
    bundleId: "bnd-20261216-0001",
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    keyId: KEY_ID,
    compatibility: { minClient: "0.1.40", maxClient: "0.2.0", engineMajor: 0, apps: [APP] },
    candidates: [knowledgeCandidate(), skillCandidate()],
    proposals: [
      {
        id: "pr-relax-1",
        kind: "relax_rule",
        createdAt: ISSUED,
        evidence: { runIds: ["run-1", "run-2"], summary: "同类误拦重复出现" },
        trigger: "同一规则误拦 3 次以上",
        state: "pending",
        expiresAt: EXPIRES,
      },
    ],
    fixtures: [{ events: fixtureEvents("success"), expected: { outcome: "success" } }],
    ...over,
  };
}

function signBundle(body: Omit<BuiltinBundle, "signature">, opts: { keyId?: string; privatePem?: string } = {}): BuiltinBundle {
  const value = sign(null, Buffer.from(canonicalJson(body), "utf8"), createPrivateKey(opts.privatePem ?? PRIVATE_PEM)).toString("base64");
  return { ...body, signature: { algorithm: "ed25519", value } };
}

describe("签名反馈包（Task 10）", () => {
  test("验签：错误签名、未知 key、过期、未到签发时间、版本/引擎/app 不兼容全部拒绝", () => {
    const s = store();
    const good = signBundle(unsigned());
    assert.deepEqual(verifyBuiltinBundle(good, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.43", engineMajor: 0 }), { ok: true });

    const tampered = { ...good, bundleId: "bnd-tampered-0002" };
    const r1 = verifyBuiltinBundle(tampered, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.43", engineMajor: 0 });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.code, "bad_signature");

    const unknownKey = verifyBuiltinBundle(good, { now: NOW, publicKeys: {}, clientVersion: "0.1.43", engineMajor: 0 });
    assert.equal(unknownKey.ok, false);
    if (!unknownKey.ok) assert.equal(unknownKey.code, "unknown_key");

    const expired = signBundle(unsigned({ expiresAt: "2026-12-16T00:30:00.000Z" }));
    const r2 = verifyBuiltinBundle(expired, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.43", engineMajor: 0 });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, "expired");

    const future = signBundle(unsigned({ issuedAt: "2026-12-16T02:00:00.000Z", expiresAt: EXPIRES }));
    const r3 = verifyBuiltinBundle(future, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.43", engineMajor: 0 });
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.code, "not_yet_valid");

    const wrongEngine = verifyBuiltinBundle(good, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.43", engineMajor: 1 });
    assert.equal(wrongEngine.ok, false);
    if (!wrongEngine.ok) assert.equal(wrongEngine.code, "incompatible");

    const tooOld = verifyBuiltinBundle(good, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.1.30", engineMajor: 0 });
    assert.equal(tooOld.ok, false);
    if (!tooOld.ok) assert.equal(tooOld.code, "incompatible");

    const tooNew = verifyBuiltinBundle(good, { now: NOW, publicKeys: PUBLIC_KEYS, clientVersion: "0.3.0", engineMajor: 0 });
    assert.equal(tooNew.ok, false);
    if (!tooNew.ok) assert.equal(tooNew.code, "incompatible");

    const otherApp = signBundle(unsigned({ compatibility: { minClient: "0.1.40", engineMajor: 0, apps: ["com.other.app"] } }));
    const installed = installBuiltinBundle(otherApp, baseCtx(s));
    assert.equal(installed.ok, false);
    if (!installed.ok) assert.equal(installed.code, "incompatible");
    assert.equal(s.listBuiltinCandidates().length, 0, "不兼容的包不写候选");
  });

  test("静态安全：未知原语、R2+ 动作、未知守卫规则、坏 schema 被拒绝；合法包只进候选", () => {
    const s = store();
    const badPrimitive = signBundle(
      unsigned({
        candidates: [
          knowledgeCandidate({
            payload: {
              app: APP,
              nodes: [{ id: "n1", name: "首页", kind: "home", fingerprints: ["fp1"], deepLink: null, isHome: true, activity: "A", invalid: false, lastVerifiedVersion: null, annotations: [] }],
              edges: [{ id: "e1", from: "n1", to: "n1", action: { primitive: "host.ffmpeg", args: {}, target: null }, outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] }],
            },
          }),
        ],
      }),
    );
    const r1 = installBuiltinBundle(badPrimitive, baseCtx(s));
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.code, "unknown_primitive");

    const r2Action = signBundle(
      unsigned({
        candidates: [
          knowledgeCandidate({
            payload: {
              app: APP,
              nodes: [{ id: "n1", name: "发布页", kind: "editor", fingerprints: ["fp1"], deepLink: null, isHome: true, activity: "A", invalid: false, lastVerifiedVersion: null, annotations: [] }],
              edges: [{ id: "e1", from: "n1", to: "n1", action: { primitive: "act.tap", args: {}, target: { text: "发布" } }, outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] }],
            },
          }),
        ],
      }),
    );
    const r2 = installBuiltinBundle(r2Action, baseCtx(s));
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, "r2_action");

    const skillR2 = signBundle(
      unsigned({
        candidates: [
          skillCandidate({
            payload: { name: "发帖", description: "点发布", app: APP, notes: "", steps: [{ primitive: "act.tap", target: { text: "发布" } }] },
          }),
        ],
      }),
    );
    const r3 = installBuiltinBundle(skillR2, baseCtx(s));
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.code, "r2_action");

    const skillBadPrimitive = signBundle(
      unsigned({
        candidates: [
          skillCandidate({
            payload: { name: "直连", description: "非法原语", app: APP, notes: "", steps: [{ primitive: "host.shell", args: {} }] },
          }),
        ],
      }),
    );
    const r4 = installBuiltinBundle(skillBadPrimitive, baseCtx(s));
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.equal(r4.code, "unknown_primitive");

    const guardRule = signBundle(
      unsigned({
        candidates: [
          knowledgeCandidate({
            payload: { app: APP, guardRules: [{ id: "r1", match: { textContains: ["发送"] }, category: "browse" }] },
          }),
        ],
      }),
    );
    const r5 = installBuiltinBundle(guardRule, baseCtx(s));
    assert.equal(r5.ok, false);
    if (!r5.ok) assert.equal(r5.code, "unknown_guard_rule");

    const badSchema = signBundle(
      unsigned({
        candidates: [
          knowledgeCandidate({
            payload: { app: APP, edges: [{ id: "e1", from: "n1", to: "n2", action: { primitive: "act.tap", args: {}, target: { text: "设置" } } }] },
          }),
        ],
      }),
    );
    const r6 = installBuiltinBundle(badSchema, baseCtx(s));
    assert.equal(r6.ok, false);
    if (!r6.ok) assert.equal(r6.code, "bad_candidate");

    const approvedProposal = signBundle(
      unsigned({
        candidates: [skillCandidate()],
        proposals: [{ ...unsigned().proposals![0]!, state: "approved" as const }],
      }),
    );
    const r7 = installBuiltinBundle(approvedProposal, baseCtx(s));
    assert.equal(r7.ok, false);
    if (!r7.ok) assert.equal(r7.code, "bad_candidate");

    assert.equal(s.listBuiltinCandidates().length, 0, "非法包一个候选都不落");
    assert.equal(s.graph(APP), undefined, "非法包不改变页面图");
  });

  test("稳定候选跨版本重复出现，各自验签、晋升和撤回", () => {
    const s = store();
    const one = unsigned();
    one.candidates = one.candidates.filter(c => c.kind === "skill");
    const two = structuredClone(one);
    two.bundleId = "bnd-next-version";
    two.candidates[0]!.rollbackId = "rb-next-version";
    for (const raw of [one, two]) {
      const result = installBuiltinBundle(signBundle(raw), baseCtx(s));
      assert.ok(result.ok && result.installed.length === 1);
    }
    const id = one.candidates[0]!.id;
    assert.equal(s.recordBuiltinTrial(id, two.bundleId, "p", "trial", true, NOW), true);
    const proposals = s.pendingBuiltinProposals();
    assert.equal(proposals.length, 2);
    assert.ok(s.rollbackBuiltinBundle(proposals[0]!.rollbackId, NOW).ok);
    assert.deepEqual(s.pendingBuiltinProposals().map(p => p.bundleId), [two.bundleId]);
    assert.equal(s.rollbackBuiltinBundle(one.candidates[0]!.rollbackId, NOW).ok, true);
    assert.equal(s.listBuiltinCandidates({ state: "promoted" })[0]?.bundleId, two.bundleId);
    assert.equal(s.recordBuiltinTrial(id, two.bundleId, "p", "stale", false, NOW + 1), true);
    assert.equal(s.listBuiltinCandidates({ state: "promoted" }).length, 0);
    assert.equal(s.listBuiltinCandidates({ state: "candidate" })[0]?.validation?.failures, 1);
  });

  test("合法包只安装为候选、不覆盖可信知识；提案只登记待审；离线回放与只读复验通过后才晋升", () => {
    const s = store();
    // 现有可信知识：同一 app 已有一个本地节点与流程
    s.admit(
      {
        app: APP,
        nodes: [{ id: "n-local", name: "本地首页", kind: null, fingerprints: ["fp-local"], deepLink: null, isHome: false, activity: "L", lastVerifiedVersion: null }],
      },
      { source: "exploration", runId: "run-local", judged: "dual_judge" },
      NOW,
    );
    const before = JSON.stringify(s.graph(APP)!.toSnapshot());
    const bundle = signBundle(unsigned());
    const installed = installBuiltinBundle(bundle, baseCtx(s));
    assert.equal(installed.ok, true);
    if (installed.ok) {
      assert.deepEqual(installed.installed.sort(), ["cand-knowledge-1", "cand-skill-1"]);
      assert.equal(installed.proposals.length, 1, "提案只以待审返回");
      assert.equal(installed.proposals[0]!.state, "pending");
    }
    assert.equal(JSON.stringify(s.graph(APP)!.toSnapshot()), before, "安装候选不改动现有可信知识");
    assert.equal(s.playbook("pb-bundle-open-settings"), undefined, "候选 playbook 不在可信表里");
    assert.equal(s.listBuiltinCandidates({ state: "candidate" }).length, 2);
    assert.equal(s.pendingBuiltinProposals().length, 1, "E3/E4 提案只做待审展示");
    assert.equal(s.pendingBuiltinProposals()[0]!.proposal.kind, "relax_rule");

    // 幂等：同一包再装一次不重复写
    const again = installBuiltinBundle(bundle, baseCtx(s));
    assert.equal(again.ok, true);
    if (again.ok) assert.deepEqual(again.installed, []);

    // 未通过只读复验 / 缺裁判 / 回放失败 → 不能晋升
    const noReval = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-knowledge-1", now: NOW, revalidated: false, judge });
    assert.equal(noReval.ok, false);
    assert.match(noReval.error ?? "", /只读复验/);
    const noJudge = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-knowledge-1", now: NOW, revalidated: true });
    assert.equal(noJudge.ok, false);
    assert.match(noJudge.error ?? "", /裁判/);
    const failedReplay = promoteBuiltinCandidate({
      store: s,
      bundle,
      candidateId: "cand-knowledge-1",
      now: NOW,
      revalidated: true,
      judge: () => ({ pass: false }),
    });
    assert.equal(failedReplay.ok, false);
    assert.match(failedReplay.error ?? "", /离线回放未通过/);
    assert.equal(s.listBuiltinCandidates()[0]!.state, "candidate", "失败后仍是候选");

    // 通过后晋升：节点/边/playbook/注释/负向标注入库，来源记 bundle 与 rollbackId
    const ok = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-knowledge-1", now: NOW, revalidated: true, judge });
    assert.equal(ok.ok, true);
    assert.equal(s.graph(APP)!.node("n-home")?.name, "首页");
    assert.ok(s.graph(APP)!.edge("e-open-settings"));
    assert.equal(s.playbook("pb-bundle-open-settings")?.app, APP);
    assert.ok(s.graph(APP)!.node("n-settings")?.annotations.includes("内置提示：设置入口在首页右上"));
    assert.equal(s.graph(APP)!.edge("e-open-settings")!.negatives[0]?.source, ROLLBACK_ID);
    assert.ok(s.graph(APP)!.node("n-local"), "本地知识保留");
    assert.equal(s.listBuiltinCandidates().find((c) => c.id === "cand-knowledge-1")?.state, "promoted");

    // 落盘后重新打开仍然在
    const reopened = KnowledgeStore.open(join((s as unknown as { dir: string }).dir));
    assert.equal(reopened.listBuiltinCandidates().find((c) => c.id === "cand-knowledge-1")?.state, "promoted");
    assert.ok(reopened.graph(APP)!.node("n-home"));

    // 技能候选：晋升返回内容，由调用方登记（仍从候选开始）
    const skill = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-skill-1", now: NOW, revalidated: true, judge });
    assert.equal(skill.ok, true);
    assert.equal(skill.kind, "skill");
    assert.equal((skill.payload as { name: string }).name, "打开设置");
  });

  test("与现有可信知识冲突时拒绝晋升，不覆盖本地内容", () => {
    const s = store();
    s.admit(
      {
        app: APP,
        nodes: [{ id: "n-home", name: "本地首页", kind: null, fingerprints: ["fp-home"], deepLink: null, isHome: true, activity: "A", lastVerifiedVersion: null }],
      },
      { source: "exploration", runId: "run-local", judged: "dual_judge" },
      NOW,
    );
    const bundle = signBundle(unsigned());
    assert.equal(installBuiltinBundle(bundle, baseCtx(s)).ok, true);
    const r = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-knowledge-1", now: NOW, revalidated: true, judge });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /已存在|指纹/);
    assert.equal(s.graph(APP)!.node("n-home")?.name, "本地首页", "本地可信节点没被覆盖");
    assert.equal(s.playbook("pb-bundle-open-settings"), undefined);
    const conflict = s.listBuiltinCandidates().find(c => c.id === "cand-knowledge-1")?.conflict;
    assert.equal(conflict?.code, "duplicate_node");
    assert.equal(conflict?.at, NOW);
    assert.equal(s.listBuiltinCandidates().find((c) => c.id === "cand-knowledge-1")?.state, "candidate");
  });

  test("回滚按 rollbackId 精确撤销本包贡献，不动其他运行的节点/边/流程结果", () => {
    const s = store();
    // 本地运行先贡献一个节点
    s.admit(
      { app: APP, nodes: [{ id: "n-local", name: "本地页", kind: null, fingerprints: ["fp-local"], deepLink: null, isHome: false, activity: "L", lastVerifiedVersion: null }] },
      { source: "exploration", runId: "run-local", judged: "dual_judge" },
      NOW,
    );
    const bundle = signBundle(unsigned());
    assert.equal(installBuiltinBundle(bundle, baseCtx(s)).ok, true);
    assert.equal(promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-knowledge-1", now: NOW, revalidated: true, judge }).ok, true);

    const res = rollbackBuiltinBundle(s, ROLLBACK_ID, NOW);
    assert.equal(res.ok, true);
    assert.deepEqual(res.rolledBack, { nodes: 2, edges: 1, playbooks: 1, negatives: 1, annotations: 1 });
    assert.equal(s.graph(APP)!.node("n-home")?.invalid, true, "节点标为失效而不是删除");
    assert.equal(s.graph(APP)!.edge("e-open-settings")?.invalid, true);
    assert.equal(s.graph(APP)!.edge("e-open-settings")!.negatives.length, 0, "本包负向标注被移除");
    assert.equal(s.playbook("pb-bundle-open-settings"), undefined, "没有本地运行结果的 playbook 被删除");
    assert.equal(s.graph(APP)!.node("n-local")?.invalid, false, "本地运行的节点不受影响");
    assert.equal(s.listBuiltinCandidates().find((c) => c.id === "cand-knowledge-1")?.state, "rolled_back");

    // 第二个包：playbook 已被本地运行用过（有 runId 结果）→ 回滚只标失效，保留本地结果
    const rb2 = "rb-bundle-0003";
    const bundle2 = signBundle(
      unsigned({
        bundleId: "bnd-20261216-0002",
        candidates: [
          knowledgeCandidate({
            id: "cand-knowledge-2",
            rollbackId: rb2,
            payload: {
              app: APP,
              nodes: [{ id: "n-b2", name: "包二页面", kind: "home", fingerprints: ["fp-b2"], deepLink: null, isHome: false, activity: "C", invalid: false, lastVerifiedVersion: null, annotations: [] }],
              playbooks: [
                {
                  id: "pb-bundle-2",
                  app: APP,
                  template: "包二流程",
                  steps: [{ from: "n-b2", action: { primitive: "act.tap", args: {}, target: { text: "设置" } }, to: "n-b2" }],
                  outcomes: [],
                  invalid: false,
                },
              ],
            },
          }),
        ],
      }),
    );
    assert.equal(installBuiltinBundle(bundle2, baseCtx(s)).ok, true);
    assert.equal(promoteBuiltinCandidate({ store: s, bundle: bundle2, candidateId: "cand-knowledge-2", now: NOW, revalidated: true, judge }).ok, true);
    s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-bundle-2", success: true, runId: "run-local-2" }] }, { source: "exploration", runId: "run-local-2", judged: "run_verified" }, NOW);
    const res2 = rollbackBuiltinBundle(s, rb2, NOW);
    assert.equal(res2.ok, true);
    assert.equal(res2.rolledBack.playbooks, 1);
    assert.equal(s.playbook("pb-bundle-2")?.invalid, true, "本地运行用过的流程保留但失效");
    assert.equal(s.playbook("pb-bundle-2")?.outcomes.length, 1, "本地运行结果不丢");
    assert.equal(s.graph(APP)!.node("n-b2")?.invalid, true);
    assert.equal(rollbackBuiltinBundle(s, "rb-does-not-exist", NOW).ok, false);
  });

  test("反馈包提案不能直接安装为可执行配置；安全检查对空 fixture 的晋升也不放行", () => {
    const s = store();
    const bundle = signBundle(unsigned({ candidates: [skillCandidate()], fixtures: [] }));
    assert.deepEqual(checkBundleSafety(bundle), { ok: true });
    assert.equal(installBuiltinBundle(bundle, baseCtx(s)).ok, true);
    const r = promoteBuiltinCandidate({ store: s, bundle, candidateId: "cand-skill-1", now: NOW, revalidated: true, judge });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /离线回放未通过/);
    assert.equal(s.pendingBuiltinProposals().length, 1);
    assert.equal(s.pendingBuiltinProposals()[0]!.proposal.kind, "relax_rule");
  });
});
